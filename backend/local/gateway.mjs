import { createServer } from "node:http";
import {
  generateKeyPair,
  exportJWK,
  SignJWT,
  jwtVerify,
  createLocalJWKSet,
} from "jose";
import { handler } from "../build/lambda/api/index.cjs";

export async function gateway(port = 0, bind = "127.0.0.1") {
  const keys = await generateKeyPair("RS256");
  const jwks = {
    keys: [
      {
        ...(await exportJWK(keys.publicKey)),
        kid: "local",
        alg: "RS256",
        use: "sig",
      },
    ],
  };
  const resolveKey = createLocalJWKSet(jwks);
  let issuer;
  const sign = (claims = {}) =>
    new SignJWT({
      sub: "local-owner",
      token_use: "access",
      client_id: "film-local",
      scope: "film-assets/access",
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: "local" })
      .setIssuer(claims.iss ?? issuer)
      .setExpirationTime(claims.exp ?? "5m")
      .sign(keys.privateKey);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, issuer);
      const path = url.pathname;
      if (req.headers.origin === "http://localhost:3000") {
        res.setHeader("access-control-allow-origin", req.headers.origin);
        res.setHeader(
          "access-control-allow-headers",
          // X-Local-Test: the frontend's local sign-in asks /local/token with it.
          "Authorization, Content-Type, Idempotency-Key, X-Local-Test",
        );
        res.setHeader(
          "access-control-allow-methods",
          "GET, POST, PATCH, DELETE, OPTIONS",
        );
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      if (path === "/.well-known/jwks.json") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(jwks));
        return;
      }
      if (
        path === "/local/token" &&
        req.method === "POST" &&
        req.headers["x-local-test"] === "1"
      ) {
        res.setHeader("cache-control", "no-store");
        res.end(await sign());
        return;
      }
      let claims;
      if (path !== "/health") {
        try {
          const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
          if (!match) throw Error();
          ({ payload: claims } = await jwtVerify(match[1], resolveKey, {
            issuer,
            algorithms: ["RS256"],
            requiredClaims: ["exp", "sub"],
          }));
          if (
            !claims.sub ||
            claims.token_use !== "access" ||
            claims.client_id !== "film-local"
          )
            throw Error();
        } catch {
          res.writeHead(401).end();
          return;
        }
        if (!String(claims.scope).split(" ").includes("film-assets/access")) {
          res.writeHead(403).end();
          return;
        }
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        // The API's largest body (estimates and jobs, src/app.ts); it applies
        // the 16 KB limit of every other route itself.
        if (size > 128 * 1024) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const result = await handler(
        {
          version: "2.0",
          routeKey: req.method + " " + path,
          rawPath: path,
          rawQueryString: url.search.slice(1),
          queryStringParameters: Object.fromEntries(url.searchParams),
          headers: Object.fromEntries(
            Object.entries(req.headers).map(([name, value]) => [
              name,
              Array.isArray(value) ? value.join(",") : value,
            ]),
          ),
          body: chunks.length
            ? Buffer.concat(chunks).toString("utf8")
            : undefined,
          isBase64Encoded: false,
          requestContext: {
            http: { method: req.method, path, sourceIp: "127.0.0.1" },
            authorizer: claims ? { jwt: { claims } } : undefined,
          },
        },
        {},
      );
      res.writeHead(result.statusCode, result.headers).end(result.body);
    } catch {
      res.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(port, bind, resolve),
  );
  issuer = "http://127.0.0.1:" + server.address().port;
  return {
    issuer,
    sign,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
