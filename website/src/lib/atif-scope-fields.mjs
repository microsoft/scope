// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

/** Describe the input type and bounds; the disclosure also preserves exact validation patterns. */
function accepted(schema) {
	if (schema === true) return 'any JSON value';
	if (schema === false) return 'no values';
	if ('const' in schema) return `${schema.type}: ${JSON.stringify(schema.const)}`;
	if (schema.enum) return `${schema.type}: ${schema.enum.map(value => JSON.stringify(value)).join(' or ')}`;
	const choices = schema.oneOf ?? schema.anyOf;
	if (choices) {
		if (choices.every(choice => choice.type === 'object')) return `one of ${choices.length} object shapes below`;
		return choices.map(accepted).join(' or ');
	}
	const type = schema.type === 'array' ? `array<${accepted(schema.items ?? true)}>` :
		Array.isArray(schema.type) ? schema.type.join(' or ') : schema.type;
	if (!type && Object.keys(schema).length) throw new Error(`Unsupported field schema: ${JSON.stringify(schema)}`);
	const bounds = [
		schema.format,
		schema.minLength !== undefined && `min length ${schema.minLength}`,
		schema.minItems !== undefined && `min items ${schema.minItems}`,
		schema.minimum !== undefined && `≥ ${schema.minimum}`,
		schema.exclusiveMinimum !== undefined && `> ${schema.exclusiveMinimum}`,
		schema.maximum !== undefined && `≤ ${schema.maximum}`,
		schema.exclusiveMaximum !== undefined && `< ${schema.exclusiveMaximum}`,
	].filter(Boolean);
	return `${type ?? 'any JSON value'}${bounds.length ? ` (${bounds.join('; ')})` : ''}`;
}

/** Keep required keys local to the containing object, including each distinct union branch. */
export function scopeFieldTables(schema) {
	const tables = [];
	function visit(node, path, condition = '') {
		if (node.type === 'object' && node.properties) {
			const fields = Object.entries(node.properties);
			tables.push({ path, condition, rows: fields.map(([field, value]) => ({
				field, type: accepted(value), required: node.required?.includes(field) ?? false,
				defaultValue: Object.hasOwn(value, 'default') ? JSON.stringify(value.default) : undefined,
			})) });
			for (const [field, value] of fields) visit(value, path ? `${path}.${field}` : field, condition);
		} else if (node.type === 'array' && node.items) {
			visit(node.items, `${path}[]`, condition);
		} else {
			for (const [i, branch] of (node.oneOf ?? node.anyOf ?? []).entries()) {
				const tag = Object.entries(branch.properties ?? {}).find(([, v]) => Object.hasOwn(v, 'const'));
				const label = tag ? `${tag[0]} = ${JSON.stringify(tag[1].const)}` : `alternative ${i + 1}`;
				visit(branch, path, [condition, label].filter(Boolean).join(', '));
			}
		}
	}
	visit(schema, '');
	return tables;
}
