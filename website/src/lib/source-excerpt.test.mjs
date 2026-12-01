// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceExcerpt } from './source-excerpt.mjs';

test('excerpts follow whole TypeScript declarations as surrounding lines move', () => {
	const body = 'export const limit = 3;\nexport interface Bounds {\n  min: number;\n}';
	const source = `// shifted\n\n${body}\nconst unrelated = 1;`;
	assert.deepEqual(sourceExcerpt(source, 'bounds.ts', 'limit', 'Bounds'), { start: 3, end: 6, code: body });
	assert.throws(() => sourceExcerpt(source, 'bounds.ts', 'removed'), /Expected one declaration/);
	assert.throws(() => sourceExcerpt(source, 'bounds.ts', 'Bounds', 'limit'), /Reversed/);
});
