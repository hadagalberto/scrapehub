// Le/escreve o .env preservando linhas existentes — usado pela tela de
// configuracao de chaves do dashboard, pra nao precisar editar o arquivo na mao.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import dotenv from "dotenv";
import { writeAtomically } from "./atomicFile.js";

export function readEnvFile(path) {
  if (!existsSync(path)) return {};
  return dotenv.parse(readFileSync(path, "utf-8"));
}

export function upsertEnvVar(path, key, value) {
  if (!/^[A-Z0-9_]+$/.test(key) || /[\x00-\x1f\x7f]/.test(value)) {
    throw Object.assign(new Error("chave de configuracao invalida"), { status: 400 });
  }
  // Pick a literal form dotenv reads back verbatim, including keys containing #.
  const assignment = [value, `'${value}'`, `"${value}"`, `\`${value}\``]
    .map((literal) => `${key}=${literal}`)
    .find((line) => dotenv.parse(line)[key] === value);
  if (assignment === undefined) {
    throw Object.assign(new Error("value nao pode ser representado no .env"), { status: 400 });
  }
  mkdirSync(dirname(path), { recursive: true });
  const source = existsSync(path) ? readFileSync(path, "utf-8") : "";
  // Match dotenv assignment forms and consume quoted multiline values as a unit.
  const entries = /^[ \t]*(?:export[ \t]+)?([\w.-]+)(?:[ \t]*=[ \t]*|:[ \t]+)(?:'(?:\\'|[^'])*'|"(?:\\"|[^"])*"|`(?:\\`|[^`])*`|[^\r\n]*)[^\r\n]*/gm;
  let found = false;
  let next = source.replace(entries, (line, name) => {
    if (name !== key) return line;
    found = true;
    return assignment;
  });
  if (!found) {
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    if (next && !next.endsWith("\n")) next += newline + newline;
    next += assignment;
  }
  writeAtomically(path, next, 0o600);
}

// Uma env var pode guardar varias chaves do mesmo provider, separadas por
// virgula (rotacao round-robin no adapter) — usado pra somar free tiers de
// varias contas do mesmo provider.

export function parseKeyList(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
}

export function getKeyList(path, key) {
  const map = readEnvFile(path);
  return parseKeyList(map[key]);
}

export function addKey(path, key, value) {
  const list = getKeyList(path, key);
  if (!value || list.includes(value)) return list;
  if (value.includes(",")) {
    throw Object.assign(new Error("value precisa conter uma unica chave"), { status: 400 });
  }
  list.push(value);
  upsertEnvVar(path, key, list.join(","));
  return list;
}

export function removeKeyAt(path, key, index) {
  const list = getKeyList(path, key);
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return list;
  list.splice(index, 1);
  upsertEnvVar(path, key, list.join(","));
  return list;
}
