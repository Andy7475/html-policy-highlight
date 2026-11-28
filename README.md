# html-policy-highlight

A single-page demo of why policies should be published as **HTML with an ID on every element**, not as PDF or markdown.

Load a policy (a sample loads on start, or upload `.docx`, `.md` or `.html`). The page gives every heading, paragraph, list item, image and table row a clause-style ID such as `s3-2-p1` or `s4-t1-r1`. Ask a question: Claude gets the document as one chunk per ID and answers with citations to those IDs. The page checks every citation against the document, flags any the model made up, and highlights the exact paragraph or table row it cited.

- **Show chunks** displays the IDs and the exact text sent to the model.
- **Download tagged HTML** gives you your policy back with the IDs added, so links like `policy.html#s4-t1-r1` work.

Spec: [issue #1](https://github.com/Andy7475/html-policy-highlight/issues/1).

## Using it

You need an Anthropic API key. Paste it in the box at the top. It is stored only in your browser (`localStorage`) and sent only to `api.anthropic.com`. The page calls the API directly from the browser, so use a key with a low spend limit and don't use the page on a shared computer.

## How the IDs work

| Element | ID | Example |
|---|---|---|
| Single top heading | `doc-title` | |
| Section heading | `s` + section numbers | `s3-2` |
| Paragraph / list item / image | section + type + number | `s3-2-p1`, `s5-li3`, `s5-img1` |
| Table row | section + table + row | `s4-t1-r1` (header row: `s4-t1-head`) |
| Content before the first heading | section `s0` | `s0-p1` |
| Document with no headings | type + number | `p-1`, `li-2` |

IDs already present in uploaded HTML are kept.

## Deploying to GitHub Pages

The site is just `index.html` with no build step. In the repository settings: **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `(root)`**.

## Tests

End-to-end tests drive the page in Chromium with Playwright. The CDN libraries are served from `node_modules` and the Anthropic API is mocked, so no key or network is needed.

```bash
cd tests && npm install && npm test
```

Playwright must be installed with a Chromium browser.
