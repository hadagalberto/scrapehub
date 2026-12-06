// Uso: node main.js maps "pizzaria" --location "Sao Paulo, BR"
import { search } from "./gateway/client.js";

function parseArgs(argv) {
  const [engine, query, ...rest] = argv;
  const options = { q: query };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--location") {
      const location = rest[++i];
      if (!location || location.startsWith("--")) throw new Error("--location precisa de um valor");
      options.location = location;
    }
    if (rest[i] === "--no-cache") options.useCache = false;
  }
  return { engine, options };
}

async function main() {
  try {
    const { engine, options } = parseArgs(process.argv.slice(2));
    if (!engine || !options.q) {
      console.error('Uso: node main.js <maps|serp|web> "query" [--location "..."] [--no-cache]');
      process.exitCode = 1;
      return;
    }
    const result = await search(engine, options);
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error("Erro:", e.message);
    process.exitCode = 1;
  }
}

main();
