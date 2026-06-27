#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

function readArg(name, fallback = null) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];

  const prefix = `${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : fallback;
}

const options = {
  outDir: path.resolve(repoRoot, readArg("--out", "dist/zhihu")),
  assetBaseUrl: readArg("--asset-base-url", ""),
  keepSvg: process.argv.includes("--keep-svg"),
};

const warnings = [];
const written = [];

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function toPosixPath(value) {
  return value.split(path.sep).join("/");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function chapterIdFromDir(dirName) {
  return dirName.match(/^(s\d{2})_/)?.[1] ?? null;
}

function chapterNumber(chapter) {
  return Number(chapter.id.slice(1));
}

function listChapters() {
  return fs
    .readdirSync(repoRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((dirName) => /^s\d{2}_/.test(dirName))
    .map((dirName) => {
      const id = chapterIdFromDir(dirName);
      const dirPath = path.join(repoRoot, dirName);
      const readmePath = path.join(dirPath, "README.md");
      return id && fs.existsSync(readmePath)
        ? { id, dirName, dirPath, readmePath }
        : null;
    })
    .filter(Boolean)
    .sort((a, b) => chapterNumber(a) - chapterNumber(b));
}

function titleFromMarkdown(markdown, fallback) {
  return markdown.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? fallback;
}

function isLanguageSwitcher(line) {
  return (
    line.includes("[中文](README.md)") &&
    line.includes("[English](README.en.md)") &&
    line.includes("[日本語](README.ja.md)")
  );
}

function isChapterNav(line) {
  const normalized = line
    .replace(/`/g, "")
    .replace(/\[[^\]]+\]\([^)]+\)/g, "s00")
    .trim();

  return /^s\d{2}\b.*→.*s\d{2}/.test(normalized);
}

function convertSvgToPng(srcPath, destPath) {
  const qlmanage = spawnSync("command", ["-v", "qlmanage"], {
    shell: true,
    encoding: "utf8",
  });
  if (qlmanage.status !== 0) return false;

  ensureDir(path.dirname(destPath));
  const result = spawnSync(
    "qlmanage",
    ["-t", "-s", "1800", "-o", path.dirname(destPath), srcPath],
    { encoding: "utf8" }
  );
  if (result.status !== 0) return false;

  const generated = path.join(
    path.dirname(destPath),
    `${path.basename(srcPath)}.png`
  );
  if (!fs.existsSync(generated)) return false;
  fs.renameSync(generated, destPath);
  return true;
}

function copyOrConvertImage(chapter, imageSrc) {
  if (/^(https?:|data:|#)/.test(imageSrc)) return imageSrc;

  const sourcePath = path.resolve(chapter.dirPath, imageSrc);
  if (!fs.existsSync(sourcePath)) {
    warnings.push(`${chapter.id}: missing image ${imageSrc}`);
    return imageSrc;
  }

  const ext = path.extname(sourcePath).toLowerCase();
  const assetDir = path.join(options.outDir, "assets", chapter.dirName);
  const sourceBase = path.basename(sourcePath, ext);
  const outputExt = ext === ".svg" && !options.keepSvg ? ".png" : ext;
  const outputPath = path.join(assetDir, `${sourceBase}${outputExt}`);
  const outputRel = toPosixPath(path.relative(options.outDir, outputPath));

  ensureDir(assetDir);
  if (!fs.existsSync(outputPath)) {
    if (ext === ".svg" && !options.keepSvg) {
      const converted = convertSvgToPng(sourcePath, outputPath);
      if (!converted) {
        const fallbackPath = path.join(assetDir, path.basename(sourcePath));
        fs.copyFileSync(sourcePath, fallbackPath);
        warnings.push(
          `${chapter.id}: could not convert ${imageSrc}; copied SVG fallback`
        );
        return imagePathForMarkdown(
          toPosixPath(path.relative(options.outDir, fallbackPath))
        );
      }
    } else {
      fs.copyFileSync(sourcePath, outputPath);
    }
  }

  return imagePathForMarkdown(outputRel);
}

function imagePathForMarkdown(outputRel) {
  if (options.assetBaseUrl) {
    return `${options.assetBaseUrl.replace(/\/$/, "")}/${outputRel}`;
  }
  return `./${outputRel}`;
}

function rewriteImages(line, chapter) {
  return line.replace(
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
    (_match, alt, src) => `![${alt}](${copyOrConvertImage(chapter, src)})`
  );
}

function cleanMarkdown(markdown, chapter) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  let detailsDepth = 0;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence;
      out.push(line);
      continue;
    }

    if (!inFence) {
      const trimmed = line.trim();
      const detailsOpen = trimmed === "<details>";
      const detailsClose = trimmed === "</details>";
      const summary = trimmed.match(/^<summary>(.+)<\/summary>$/);

      if (isLanguageSwitcher(line) || isChapterNav(line)) continue;
      if (/^<!--.*-->$/.test(trimmed)) continue;
      if (detailsOpen) {
        detailsDepth += 1;
        continue;
      }
      if (summary) {
        const level = Math.min(3, Math.max(2, detailsDepth + 1));
        out.push("");
        out.push(`${"#".repeat(level)} ${summary[1].trim()}`);
        out.push("");
        continue;
      }
      if (detailsClose) {
        detailsDepth = Math.max(0, detailsDepth - 1);
        continue;
      }

      out.push(rewriteImages(line, chapter));
      continue;
    }

    out.push(line);
  }

  return out
    .join("\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trimEnd()
    .concat("\n");
}

function outputFilename(chapter) {
  return `${String(chapterNumber(chapter)).padStart(2, "0")}-${chapter.dirName.replace(
    /_/g,
    "-"
  )}.md`;
}

function writeFile(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content);
  written.push(path.relative(repoRoot, filePath));
}

function copyGuideImage(filename) {
  const sourcePath = path.join(repoRoot, "docs", "zhihu-assets", filename);
  if (!fs.existsSync(sourcePath)) {
    warnings.push(`column guide: missing image ${filename}`);
    return filename;
  }

  const ext = path.extname(sourcePath).toLowerCase();
  const sourceBase = path.basename(sourcePath, ext);
  const assetDir = path.join(options.outDir, "assets", "column-guide");
  const outputExt = ext === ".svg" && !options.keepSvg ? ".png" : ext;
  const outputPath = path.join(assetDir, `${sourceBase}${outputExt}`);
  const outputRel = toPosixPath(path.relative(options.outDir, outputPath));

  ensureDir(assetDir);
  if (!fs.existsSync(outputPath)) {
    if (ext === ".svg" && !options.keepSvg) {
      const converted = convertSvgToPng(sourcePath, outputPath);
      if (!converted) {
        const fallbackPath = path.join(assetDir, path.basename(sourcePath));
        fs.copyFileSync(sourcePath, fallbackPath);
        warnings.push(
          `column guide: could not convert ${filename}; copied SVG fallback`
        );
        return imagePathForMarkdown(
          toPosixPath(path.relative(options.outDir, fallbackPath))
        );
      }
    } else {
      fs.copyFileSync(sourcePath, outputPath);
    }
  }

  return imagePathForMarkdown(outputRel);
}

function buildIndex(chapters, meta) {
  const rows = chapters.map((chapter) => {
    const title = meta.get(chapter.id)?.title ?? chapter.id;
    return `${String(chapterNumber(chapter)).padStart(2, "0")}. **${title}**`;
  });
  const harnessValueImage = copyGuideImage("harness-value.svg");
  const systemMapImage = copyGuideImage("system-map.svg");
  const learningPathImage = copyGuideImage("learning-path.svg");

  return `# 从一个 while True 到完整 Agent Harness：专栏导读

过去一年，很多人都在谈 Agent。

有人把 Agent 理解成提示词工作流，有人把它理解成几个 API 串起来的自动化脚本，也有人把它理解成一个会自己写代码、跑测试、查错误、修问题的“数字同事”。

这个专栏想讲清楚的是另一件更底层的事：

**Agent 的智能来自模型，但 Agent 能不能真正干活，取决于它周围那套 Harness。**

![Agent 的智能来自模型，能力落地靠 Harness](${harnessValueImage})

所谓 Harness，就是模型和真实世界之间的工程层。它负责把模型的意图变成行动，把文件系统、Shell、权限、任务、记忆、上下文、后台任务、团队协作、插件协议这些东西组织起来，让模型不只是“会回答”，而是真的能完成一个持续推进的任务。

如果把模型看成驾驶者，Harness 就是车、路、仪表盘、刹车、导航和维修系统。驾驶者再强，没有这些东西，也只能坐在原地想象。

这套专栏会用一个可运行的教学项目，从零开始拆出一个编程 Agent Harness。

它不是教你怎么写更玄的提示词，也不是教你搭一个漂亮的工作流画布。它更像是一套工程解剖课：我们从最小的 Agent 循环开始，一层层加工具、权限、规划、子 Agent、记忆、压缩、任务系统、后台执行、定时调度、团队协作、worktree 隔离和 MCP 插件，最后把所有机制重新放回同一个主循环里。

## 这套专栏适合谁

如果你正在做 AI 编程工具、Agent 平台、自动化研发系统，或者只是想真正理解 Claude Code、Codex、Cursor 这类产品背后的工程结构，这套专栏会很适合你。

它默认你至少能读 Python 代码，知道 LLM API 的基本调用方式，也愿意从“产品功能”往下看一层，去理解功能背后的控制流、状态管理和边界设计。

读完之后，你不一定会立刻拥有一个生产级 Agent 产品，但你会知道一个能干活的 Agent Harness 通常由哪些部分组成，每个部分解决什么问题，以及为什么这些机制最后仍然要回到一个简单的循环。

## 核心观点

这套专栏有几个反复出现的判断。

第一，**不要把 Agent 神秘化**。最小可用的 Agent，其实就是一个循环：模型提出工具调用，系统执行工具，把结果喂回模型，直到模型不再调用工具。

第二，**复杂度应该长在 Harness 上，而不是塞进提示词里**。工具、权限、记忆、任务、团队协作、后台执行，这些都应该变成清晰的工程机制，而不是靠一段越来越长的系统提示词硬撑。

第三，**生产级 Agent 的难点不是“让模型调用一次工具”，而是让它在长任务里持续、可靠、可恢复地工作**。这就需要权限边界、上下文压缩、错误恢复、任务持久化、后台任务、协作协议和隔离环境。

第四，**机制很多，循环一个**。无论加多少层能力，最终都应该能回到同一个核心：观察、推理、行动、反馈，再观察。

![所有机制最后都回到同一个循环](${systemMapImage})

## 阅读路线

专栏一共 20 篇，可以按六个阶段来读。

![20 篇文章的六阶段阅读路线](${learningPathImage})

**第一阶段：让 Agent 能动手**

先从最小循环开始，然后给模型更多工具，并在工具执行前加权限和 hook。这个阶段解决的是“模型如何碰到真实世界”。

**第二阶段：让 Agent 做复杂任务**

加入 TodoWrite、子 Agent 和技能加载，让 Agent 不只是一步一答，而是能拆任务、隔离上下文、按需加载知识。

**第三阶段：让 Agent 记住、压缩和恢复**

长任务一定会遇到上下文爆炸、信息丢失和错误中断。记忆、系统提示组装、错误恢复和上下文压缩，是让 Agent 能持续工作的基础。

**第四阶段：让任务长期运行**

加入任务系统、后台任务和定时调度。到这里，Agent 不再只是一次对话里的助手，而开始具备长期执行和自动触发的能力。

**第五阶段：让多个 Agent 协作**

通过消息总线、团队协议、自主认领任务和 worktree 隔离，把单 Agent 扩展成多 Agent 协作系统。

**第六阶段：接入外部能力，回到完整系统**

最后通过 MCP 插件接入外部工具，并在综合章把前面所有机制放回一个完整 Agent Harness。

## 文章列表

${rows.join("\n")}

## 怎么使用这套内容

建议不要只看文章。每一章都配有可运行的代码，你可以一边读，一边把对应章节跑起来，看模型什么时候调用工具、工具结果如何回到消息列表、状态如何变化。

如果你只想建立全局理解，可以先快速读 s01、s02、s08、s12、s15、s20。这几篇基本覆盖了主循环、工具、上下文、任务、协作和完整系统。

如果你想动手实现自己的 Agent Harness，就从 s01 按顺序读到 s20。不要跳太快，因为后面的机制几乎都建立在前面的循环、消息和工具分发之上。

这套专栏的目标不是让你复制一份 Claude Code，而是让你看懂它一类系统的骨架。

当你理解了这个骨架，再面对任何领域的 Agent，问题就会变得清楚很多：

它有哪些工具？怎么观察环境？怎么管理上下文？怎么控制权限？怎么恢复错误？任务如何持久化？多个 Agent 如何通信？外部能力怎么接入？

这些问题的答案，才是真正的 Agent Harness 工程。
`;
}

function buildChecklist() {
  return `# 知乎导入检查清单

## 推荐流程

1. 在知乎专栏中新建文章。
2. 点编辑器右上方“导入”。
3. 优先导入本目录下的单篇 Markdown。
4. 如果图片没有自动进入正文，改用“图片”按钮上传对应的 \`assets/\` 目录图片，或先把 \`assets/\` 发布到公开图床/静态站点后重新导出。

## 重点检查

- 标题不超过知乎标题限制。
- SVG 已导出为 PNG，避免编辑器不识别。
- \`<details>\` 折叠块已展开成普通标题。
- 代码块语言标记保留为 \`\`\`python\`、\`\`\`sh\` 等。
- 表格导入后没有错列。
- 章节间相对链接可按发布后的知乎文章地址手动替换。

## 带公开图片地址重新导出

如果你把 \`dist/zhihu/assets\` 上传到了静态资源地址，可以重新执行：

\`\`\`sh
node scripts/export-zhihu.mjs --asset-base-url https://example.com/zhihu
\`\`\`

生成的 Markdown 会把图片链接改成公开 URL，更适合直接导入。
`;
}

function main() {
  fs.rmSync(options.outDir, { recursive: true, force: true });
  ensureDir(options.outDir);

  const chapters = listChapters();
  const meta = new Map();

  for (const chapter of chapters) {
    const raw = fs.readFileSync(chapter.readmePath, "utf8");
    const title = titleFromMarkdown(raw, chapter.id);
    meta.set(chapter.id, { title });

    if (title.length > 100) {
      warnings.push(`${chapter.id}: title is ${title.length} chars`);
    }

    const cleaned = cleanMarkdown(raw, chapter);
    writeFile(path.join(options.outDir, outputFilename(chapter)), cleaned);
  }

  writeFile(path.join(options.outDir, "00-column-index.md"), buildIndex(chapters, meta));
  writeFile(path.join(options.outDir, "zhihu-import-checklist.md"), buildChecklist());

  console.log(`Exported ${chapters.length} chapters to ${path.relative(repoRoot, options.outDir)}`);
  for (const file of written) console.log(`- ${file}`);

  if (warnings.length > 0) {
    console.log("\nWarnings:");
    for (const warning of warnings) console.log(`- ${warning}`);
  }
}

main();
