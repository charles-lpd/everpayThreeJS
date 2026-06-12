import { client } from '../lib/qwen';
import { codeReviewSystemPrompt } from '../prompts/codeReview';
import {
  getRepoFiles,
  getPRFiles,
  getCommitFiles,
  getPRInfo,
  createPRReviewComment,
} from '../tools/github';

type RepoTarget = {
  type: 'repo';
  owner: string;
  repo: string;
  branch?: string;
};
type PRTarget = {
  type: 'pr';
  owner: string;
  repo: string;
  pullNumber: number;
  autoComment?: boolean;
};
type CommitTarget = {
  type: 'commit';
  owner: string;
  repo: string;
  sha: string;
};

type CodeReviewTarget = RepoTarget | PRTarget | CommitTarget;

const REVIEW_DIMENSIONS = [
  {
    name: '代码质量',
    focus: '关注代码的可读性、可维护性、命名规范、设计模式使用等。',
  },
  {
    name: '潜在 Bug',
    focus: '关注逻辑错误、空指针、并发问题、内存泄漏、边缘情况处理等。',
  },
  {
    name: '性能问题',
    focus: '关注算法复杂度、不必要的资源开销、数据库/网络请求优化等。',
  },
  {
    name: '安全问题',
    focus: '关注注入攻击、越权访问、敏感数据加密、依赖漏洞等。',
  },
];

export async function* runCodeReview(pat: string, target: CodeReviewTarget) {
  // Step 1: 拉取代码
  yield { text: '正在从 GitHub 拉取代码...\n' };
  let codeContent = '';
  let prInfoText = '';

  if (target.type === 'repo') {
    const files = await getRepoFiles(
      pat,
      target.owner,
      target.repo,
      target.branch,
    );
    codeContent = files
      .map((f) => `### 文件: ${f.path}\n\`\`\`\n${f.content}\n\`\`\``)
      .join('\n\n');
    yield { text: `成功拉取 ${files.length} 个文件进行全量审查。\n` };
  } else if (target.type === 'pr') {
    const [files, prInfo] = await Promise.all([
      getPRFiles(pat, target.owner, target.repo, target.pullNumber),
      getPRInfo(pat, target.owner, target.repo, target.pullNumber),
    ]);
    prInfoText = `PR 标题: ${prInfo.title}\nPR 描述: ${prInfo.body || '无'}\n\n`;
    codeContent = files
      .map(
        (f) =>
          `### 文件: ${f.path} (+${f.additions}, -${f.deletions})\n\`\`\`diff\n${f.patch}\n\`\`\``,
      )
      .join('\n\n');
    yield {
      text: `成功获取 PR #${target.pullNumber} 的变更，共 ${files.length} 个变更文件。\n`,
    };
  } else if (target.type === 'commit') {
    const files = await getCommitFiles(
      pat,
      target.owner,
      target.repo,
      target.sha,
    );
    codeContent = files
      .map(
        (f) =>
          `### 文件: ${f.path} (+${f.additions}, -${f.deletions})\n\`\`\`diff\n${f.patch}\n\`\`\``,
      )
      .join('\n\n');
    yield {
      text: `成功获取 Commit ${target.sha.substring(0, 7)} 的变更，共 ${files.length} 个变更文件。\n`,
    };
  }

  if (!codeContent) {
    yield { text: '未发现需要审查的代码文件。\n' };
    return;
  }

  // Step 2: 并发多维度审查
  yield { text: '\n🚀 正在启动多维度并发审查 (代码质量/Bug/性能/安全)...\n' };

  const fullContext = prInfoText + codeContent;

  const reviewTasks = REVIEW_DIMENSIONS.map(async (dim) => {
    const response = await client.chat.completions.create({
      model: 'qwen3.7-plus',
      messages: [
        { role: 'system', content: codeReviewSystemPrompt },
        {
          role: 'user',
          content: `请仅针对【${dim.name}】维度进行审查。\n审查要点：${dim.focus}\n\n待审查代码上下文如下：\n\n${fullContext}`,
        },
      ],
      stream: false,
    });
    console.log(`[Workflow] ${dim.name} 审查完成`);
    return { name: dim.name, content: response.choices[0].message.content };
  });

  const results = await Promise.all(reviewTasks);
  yield { text: '✅ 多维度审查已完成。\n' };

  for (const result of results) {
    yield { text: `\n### 维度：${result.name}\n${result.content}\n` };
  }

  // Step 3: 整合总结
  yield { text: '\n📝 正在整合审查结果并生成总结建议...\n' };

  const summaryContext = results
    .map((r) => `【${r.name}】审查结论：\n${r.content}`)
    .join('\n\n');

  const stream = await client.chat.completions.create({
    model: 'qwen3.7-plus',
    messages: [
      { role: 'system', content: codeReviewSystemPrompt },
      {
        role: 'user',
        content: `以下是四个维度的详细审查结果：\n\n${summaryContext}\n\n请结合以上结果，给出：\n1. 最严重的三个问题\n2. 整体评分\n3. 最重要的改进建议`,
      },
    ],
    stream: true,
  });

  yield { text: '\n## 总结建议\n' };
  let finalSummary = '';
  for await (const chunk of stream) {
    const content = chunk.choices[0]?.delta?.content;
    if (content) {
      finalSummary += content;
      yield { text: content };
    }
  }

  // Step 4: PR 自动评论 (可选)
  if (target.type === 'pr' && target.autoComment) {
    yield { text: '\n💬 正在向 GitHub PR 发表审查评论...' };
    const commentBody = `## AI 代码审查报告\n\n${summaryContext}\n\n---\n\n### 总结建议\n${finalSummary}`;
    try {
      await createPRReviewComment(
        pat,
        target.owner,
        target.repo,
        target.pullNumber,
        commentBody,
      );
      yield { text: '\n✅ 已在 PR 上发表审查评论。\n' };
    } catch (error) {
      console.error('[Workflow] PR Comment Error:', error);
      yield {
        text: `\n❌ 发表评论失败: ${error instanceof Error ? error.message : String(error)}\n`,
      };
    }
  }
}
