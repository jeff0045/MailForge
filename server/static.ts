import express, { type Express } from "express";
import fs from "fs";
import path from "path";

/**
 * Mount /brand-heroes static route. Called from BOTH dev (server/index.ts,
 * before Vite middleware) and prod (serveStatic). Returns a real 404 when
 * the file is missing instead of falling through to the SPA's index.html —
 * inbox providers would otherwise see "200 OK + text/html" for an <img>
 * request, which is a loud spam signal and silently masks broken assets.
 */
export function mountBrandHeroes(app: Express): void {
  const brandHeroesPath = path.resolve(process.cwd(), "public", "brand-heroes");
  if (!fs.existsSync(brandHeroesPath)) return;
  app.use(
    "/brand-heroes",
    express.static(brandHeroesPath, { fallthrough: false, maxAge: "7d", immutable: true }),
    (err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      if (err && (err.statusCode === 404 || err.code === "ENOENT")) {
        res.status(404).type("text/plain").send("Not Found");
        return;
      }
      res.status(500).type("text/plain").send("Internal Server Error");
    }
  );
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(__dirname, "public");
  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  mountBrandHeroes(app);

  app.use(express.static(distPath));

  app.use("*", (_req, res) => {
    res.sendFile(path.resolve(distPath, "index.html"));
  });
}
