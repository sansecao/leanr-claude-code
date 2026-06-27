# Zhihu publishing export

This project can be published as a Zhihu column by exporting each Chinese
chapter README into either a Zhihu-friendly Markdown article or a DOCX article
with embedded images.

Prefer the DOCX workflow for Zhihu. It avoids manual image uploads because the
PNG diagrams are embedded inside each `.docx` file.

## DOCX export

Run from the repository root:

```sh
node scripts/export-zhihu-docx.mjs
```

The exporter writes files to:

```text
dist/zhihu-docx/
```

The output includes:

- `00-column-index.docx`: a column index/directory draft.
- `01-...docx` to `20-...docx`: one article per chapter, with images embedded.
- `_markdown/`: the intermediate cleaned Markdown and PNG assets used to build
  the DOCX files.

In Zhihu, use the editor's import action and choose the generated `.docx` file.

## Markdown export

Markdown export is still useful if you want a plain text source or if you host
images yourself.

Run from the repository root:

```sh
node scripts/export-zhihu.mjs
```

It writes files to:

```text
dist/zhihu/
```

The output includes:

- `00-column-index.md`: a column index/directory draft.
- `01-...md` to `20-...md`: one article per chapter.
- `assets/`: converted chapter images.
- `zhihu-import-checklist.md`: checks to run after importing into Zhihu.

## What the exporter changes

- Removes language switcher links and chapter navigation lines.
- Converts Markdown image paths from `images/*.svg` to `assets/**/*.png`.
- Converts Markdown `<details>` blocks into normal headings because Zhihu's
  editor does not preserve collapsible HTML sections reliably.
- Removes internal translation-sync HTML comments.
- Keeps code blocks, blockquotes, tables, and normal Markdown links.

## Public image URLs

If Zhihu's Markdown import does not upload local relative images, upload
`dist/zhihu/assets` to a public static host, then regenerate with:

```sh
node scripts/export-zhihu.mjs --asset-base-url https://example.com/zhihu
```

The generated Markdown will point images at the public URLs.

## Publish flow

1. Create a Zhihu column article.
2. Use the editor's import action and import one generated DOCX file.
3. Check title, images, code blocks, tables, and links.
4. Replace chapter-to-chapter links with the final Zhihu article URLs after
   the related articles are published.
