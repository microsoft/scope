---
title: Taxonome · Deterministic report
sidebar: false
toc: false
---

```js
import {renderReport} from "./report-ui.js";
import * as vega from "./vega.js";
const report = await FileAttachment("./report.json").json();
const presentation = await FileAttachment("./presentation.json").json();
```

```js
const surface = document.createElement("div");
display(surface);
const dispose = await renderReport(surface, report, vega, presentation);
invalidation.then(dispose);
```

<noscript>This interactive report needs JavaScript. The complete report.json and Observable Markdown source remain available in the packaged source directory.</noscript>
