/**
 * Local-only fixture HTTP server for Phase 6's executor tests. Never reaches
 * any external network target -- binds to 127.0.0.1 on an OS-assigned
 * ephemeral port, serves a static login form and a "dashboard" page from an
 * in-memory string, and records the last submitted username so tests can
 * assert on real fixture state rather than merely "no exception was thrown".
 */
import http from "node:http";

const LOGIN_PAGE = `<!doctype html>
<html>
<head><title>Fixture Login</title></head>
<body>
  <h1>Fixture Login</h1>
  <label for="username">Username</label>
  <input id="username" type="text" />
  <label for="password">Password</label>
  <input id="password" type="password" />
  <button id="login-btn" type="button">Log In</button>
  <script>
    document.getElementById('login-btn').addEventListener('click', function () {
      var u = document.getElementById('username').value;
      window.location.href = '/dashboard?user=' + encodeURIComponent(u);
    });
  </script>
</body>
</html>`;

function dashboardPage(user) {
  const safeUser = String(user || "").replace(/[&<>"']/g, "");
  return `<!doctype html>
<html>
<head><title>Fixture Dashboard</title></head>
<body>
  <div id="account-name">Logged in as ${safeUser}</div>
</body>
</html>`;
}

/**
 * Starts the fixture server. Returns `{ url, lastDashboardUser(), close() }`.
 * `lastDashboardUser()` reflects the most recent `/dashboard?user=...` hit,
 * or `null` if the dashboard was never reached -- the signal Phase 6's Q-004
 * and AC-007 tests use to prove a later step never ran.
 */
export function startLoginFixtureServer() {
  let lastUser = null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(LOGIN_PAGE);
      return;
    }
    if (url.pathname === "/dashboard") {
      lastUser = url.searchParams.get("user");
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(dashboardPage(lastUser));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        lastDashboardUser: () => lastUser,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}
