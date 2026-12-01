import fs from 'node:fs';
import * as acorn from 'acorn';

const file = process.argv[2];
const src = fs.readFileSync(file, 'utf8');
const ast = acorn.parse(src, { ecmaVersion: 2022, sourceType: 'script', locations: true });

const GETTER_DECL_START = Number(process.argv[3] || 302435);

function patternNames(p, out, declNode) {
  if (!p) return;
  switch (p.type) {
    case 'Identifier': out.set(p.name, declNode); break;
    case 'ObjectPattern': for (const prop of p.properties) patternNames(prop.value || prop.argument, out, declNode); break;
    case 'ArrayPattern': for (const el of p.elements) patternNames(el, out, declNode); break;
    case 'AssignmentPattern': patternNames(p.left, out, declNode); break;
    case 'RestElement': patternNames(p.argument, out, declNode); break;
    default: break;
  }
}

function collectVarNames(node, out, skipRoot) {
  if (!node || typeof node.type !== 'string') return;
  if (/Function/.test(node.type) && node !== skipRoot) return;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const d of node.declarations) patternNames(d.id, out, d);
  }
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && collectVarNames(c, out, skipRoot));
    else if (v && typeof v.type === 'string') collectVarNames(v, out, skipRoot);
  }
}

function blockLexical(statements, out) {
  for (const st of statements || []) {
    if (!st) continue;
    if (st.type === 'VariableDeclaration' && st.kind !== 'var') {
      for (const d of st.declarations) patternNames(d.id, out, d);
    } else if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id) {
      out.set(st.id.name, st);
    }
  }
}

const scopes = [];
const reports = [];

function lookup(name) {
  for (let i = scopes.length - 1; i >= 0; i--) if (scopes[i].names.has(name)) return { scope: scopes[i], decl: scopes[i].names.get(name) };
  return null;
}

function isGetterDecl(decl) {
  if (!decl) return false;
  const text = src.slice(decl.start, Math.min(decl.end, decl.start + 120));
  return /\bget\s*:\s*e\b/.test(text);
}

function walk(node) {
  if (!node || typeof node.type !== 'string') return;
  let pushed = false;
  const push = (kind, names) => { scopes.push({ kind, node, names }); pushed = true; };

  if (node.type === 'Program') {
    const names = new Map();
    blockLexical(node.body, names);
    collectVarNames(node, names, null);
    push('program', names);
  } else if (/Function/.test(node.type)) {
    const names = new Map();
    if (node.id) names.set(node.id.name, node);
    for (const p of node.params) patternNames(p, names, node);
    collectVarNames(node.body, names, node);
    push('function', names);
  } else if (node.type === 'BlockStatement') {
    const names = new Map();
    blockLexical(node.body, names);
    push('block', names);
  } else if (['ForStatement', 'ForOfStatement', 'ForInStatement'].includes(node.type)) {
    const names = new Map();
    const head = node.init || node.left;
    if (head && head.type === 'VariableDeclaration' && head.kind !== 'var') {
      for (const d of head.declarations) patternNames(d.id, names, d);
    }
    push('for', names);
  } else if (node.type === 'CatchClause') {
    const names = new Map();
    patternNames(node.param, names, node);
    push('catch', names);
  } else if (node.type === 'SwitchStatement') {
    const names = new Map();
    for (const c of node.cases) blockLexical(c.consequent, names);
    push('switch', names);
  }

  if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
    const hit = lookup(node.callee.name);
    if (hit && hit.decl && hit.decl.start >= 300000 && !isGetterDecl(hit.decl) && node.start >= 300000) {
      reports.push({
        name: node.callee.name,
        decl: `${hit.decl.type}@${hit.decl.loc.start.line}:${hit.decl.loc.start.column}`,
        declText: src.slice(hit.decl.start, Math.min(hit.decl.end, hit.decl.start + 60)).replace(/\n/g, ' '),
        loc: node.loc.start,
        text: src.slice(node.start, Math.min(node.end, node.start + 60)).replace(/\n/g, ' '),
      });
    }
  }

  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'type') continue;
    const v = node[k];
    if (Array.isArray(v)) v.forEach((c) => c && typeof c.type === 'string' && walk(c));
    else if (v && typeof v.type === 'string') walk(v);
  }
  if (pushed) scopes.pop();
}

walk(ast);
console.log('calls to a shadowing non-getter binding:', reports.length);
for (const r of reports.slice(0, 80)) console.log(`${r.loc.line}:${r.loc.column} ${r.text}   <= ${r.decl} ${r.declText}`);
