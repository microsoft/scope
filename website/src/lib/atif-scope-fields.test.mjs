// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from 'node:assert/strict';
import test from 'node:test';
import { scopeFieldTables } from './atif-scope-fields.mjs';

test('new nested fields retain scalar union branches, bounds, and falsy defaults', () => {
	// All names are synthetic: rendering must not depend on a list of known evidence fields.
	const item = { type: 'object', properties: {
		value: { anyOf: [{ type: 'string', enum: ['low', 'high'] }, { type: 'integer', minimum: -3, maximum: -1 }] },
		enabled: { type: 'boolean', default: false },
	}, required: ['value'] };
	const tables = scopeFieldTables({ type: 'object', properties: { samples: { type: 'array', items: item } } });
	assert.deepEqual(tables[1], { path: 'samples[]', condition: '', rows: [
		{ field: 'value', type: 'string: "low" or "high" or integer (≥ -3; ≤ -1)', required: true, defaultValue: undefined },
		{ field: 'enabled', type: 'boolean', required: false, defaultValue: 'false' },
	] });
});
