// Uso: node main.js maps "pizzaria" --location "Sao Paulo, BR"
const usage = 'Uso: node main.js <engine> "query" [--location "..."] [--no-cache]';

function parseArgs(argv) {
  const [engine, query, ...rest] = argv;
  if (!engine || !query || ["--location", "--no-cache"].includes(query)) throw new Error(usage);
  const options = { q: query };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--location") {
      const location = rest[++i];
      if (!location || location.startsWith("--")) throw new Error("--location precisa de um valor");
      options.location = location;
    } else if (flag === "--no-cache") {
      options.useCache = false;
    } else {
      throw new Error(`argumento inesperado ${JSON.stringify(flag)}. ${usage}`);
    }
  }
  return { engine, options };
}

async function main() {
  try {
    const { engine, options } = parseArgs(process.argv.slice(2));
    const { search } = await import("./gateway/client.js");
    const result = await search(engine, options);
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error("Erro:", e.message);
    process.exitCode = 1;
  }
}

main();
