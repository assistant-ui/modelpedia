import fs from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

const PROVIDERS_DIR = path.resolve(
  process.cwd(),
  "../../packages/data/providers",
);

/** Permanent redirects from every id a renamed provider used to have. */
function formerProviderRedirects() {
  return fs.readdirSync(PROVIDERS_DIR).flatMap((dir) => {
    const file = path.join(PROVIDERS_DIR, dir, "_provider.json");
    if (!fs.existsSync(file)) return [];
    const provider = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      id: string;
      formerly?: { id: string }[];
    };
    return (provider.formerly ?? []).map((former) => ({
      source: `/${former.id}/:path*`,
      destination: `/${provider.id}/:path*`,
      permanent: true,
    }));
  });
}

const nextConfig: NextConfig = {
  trailingSlash: false,
  async redirects() {
    return formerProviderRedirects();
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=()" },
          { key: "X-DNS-Prefetch-Control", value: "on" },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
