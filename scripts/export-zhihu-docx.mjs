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
  outDir: path.resolve(repoRoot, readArg("--out", "dist/zhihu-docx")),
  markdownDirName: readArg("--markdown-dir-name", "_markdown"),
  includeIndex: !process.argv.includes("--no-index"),
  keepMarkdown: !process.argv.includes("--no-markdown"),
};

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function run(command, args, config = {}) {
  const result = spawnSync(command, args, {
    cwd: config.cwd ?? repoRoot,
    encoding: "utf8",
    stdio: config.stdio ?? "pipe",
  });

  if (result.status !== 0) {
    const stderr = result.stderr?.trim();
    const stdout = result.stdout?.trim();
    throw new Error(
      [
        `Command failed: ${command} ${args.join(" ")}`,
        stderr ? `stderr:\n${stderr}` : "",
        stdout ? `stdout:\n${stdout}` : "",
      ]
        .filter(Boolean)
        .join("\n\n")
    );
  }

  return result;
}

function checkCommand(command, installHint) {
  const result = spawnSync("command", ["-v", command], {
    shell: true,
    encoding: "utf8",
  });

  if (result.status !== 0) {
    throw new Error(`${command} is required. ${installHint}`);
  }
}

function outputDocxName(markdownName) {
  return markdownName.replace(/\.md$/, ".docx");
}

function listMarkdownArticles(markdownDir) {
  return fs
    .readdirSync(markdownDir)
    .filter((filename) => /^\d{2}-.+\.md$/.test(filename))
    .filter((filename) => options.includeIndex || filename !== "00-column-index.md")
    .sort();
}

function generateMarkdown(markdownDir) {
  run("node", ["scripts/export-zhihu.mjs", "--out", markdownDir], {
    stdio: "inherit",
  });
}

function addDocxImageWidths(markdownDir) {
  for (const filename of fs.readdirSync(markdownDir)) {
    if (!filename.endsWith(".md")) continue;

    const filePath = path.join(markdownDir, filename);
    const markdown = fs.readFileSync(filePath, "utf8");
    const withImageWidths = markdown.replace(
      /^(!\[[^\]]*\]\([^)]+\))(?!\{)$/gm,
      "$1{width=6.4in}"
    );
    fs.writeFileSync(filePath, withImageWidths);
  }
}

function convertMarkdownToDocx(markdownDir, markdownName) {
  const inputPath = path.join(markdownDir, markdownName);
  const outputPath = path.join(options.outDir, outputDocxName(markdownName));

  run(
    "pandoc",
    [
      "--from=gfm+attributes",
      "--to=docx",
      "--standalone",
      "--resource-path",
      markdownDir,
      "--highlight-style=tango",
      "--output",
      outputPath,
      inputPath,
    ],
    { cwd: markdownDir }
  );

  return outputPath;
}

function countEmbeddedImages(docxPath) {
  const result = run("unzip", ["-l", docxPath]);
  return result.stdout
    .split("\n")
    .filter((line) => /word\/media\/.+\.(png|jpe?g|gif|webp)$/i.test(line))
    .length;
}

function main() {
  checkCommand("pandoc", "Install Pandoc or run this on a machine that has it.");
  checkCommand("unzip", "unzip is needed to verify embedded DOCX media.");

  fs.rmSync(options.outDir, { recursive: true, force: true });
  ensureDir(options.outDir);

  const markdownDir = path.join(options.outDir, options.markdownDirName);
  generateMarkdown(markdownDir);
  addDocxImageWidths(markdownDir);

  const markdownArticles = listMarkdownArticles(markdownDir);
  const results = [];

  for (const markdownName of markdownArticles) {
    const docxPath = convertMarkdownToDocx(markdownDir, markdownName);
    results.push({
      docxPath,
      images: countEmbeddedImages(docxPath),
    });
  }

  if (!options.keepMarkdown) {
    fs.rmSync(markdownDir, { recursive: true, force: true });
  }

  console.log(`\nExported ${results.length} DOCX files to ${path.relative(repoRoot, options.outDir)}`);
  for (const result of results) {
    const rel = path.relative(repoRoot, result.docxPath);
    const suffix = result.images === 1 ? "image" : "images";
    console.log(`- ${rel} (${result.images} embedded ${suffix})`);
  }
}

main();
