// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { parse } from '@babel/parser';

/** Select complete, uniquely named top-level declarations without executing product code. */
export function sourceExcerpt(source, file, from, through = from) {
	const lines = source.trimEnd().split('\n');
	if (from === undefined && through === undefined) {
		return { start: 1, end: lines.length, code: lines.join('\n') };
	}
	const statements = parse(source, { sourceType: 'module', plugins: ['typescript'] }).program.body;
	function declaration(name) {
		const matches = statements.filter(statement => {
			const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
			return node?.type === 'VariableDeclaration'
				? node.declarations.some(binding => binding.id.name === name)
				: node?.id?.name === name && name !== undefined;
		});
		if (!name || matches.length !== 1) throw new Error(`Expected one declaration of ${name} in ${file}`);
		return matches[0].loc;
	}
	const start = declaration(from).start.line;
	const end = declaration(through).end.line;
	if (end < start) throw new Error(`Reversed declaration range in ${file}: ${from}..${through}`);
	return { start, end, code: lines.slice(start - 1, end).join('\n') };
}
