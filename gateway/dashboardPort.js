export function dashboardPort(value = process.env.DASHBOARD_PORT || "4545") {
  const port = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("DASHBOARD_PORT precisa ser um inteiro entre 0 e 65535");
  }
  return port;
}
