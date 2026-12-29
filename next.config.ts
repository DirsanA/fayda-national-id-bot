import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  serverExternalPackages: ["@napi-rs/canvas", "sharp"],
  outputFileTracingIncludes: {
    "/api/telegram/webhook": ["./public/**/*"],
  },
  webpack: (config, { dev, isServer }) => {
    // PDF.js ESM fails under Webpack's eval-based development source maps.
    // Keep useful debugging information without using an eval-* devtool.
    if (dev) config.devtool = "cheap-module-source-map";
    // All PDF extraction/OCR runs on the Render worker; keep pdfjs and tesseract
    // out of Vercel server bundles (they remain available in browser bundles).
    if (isServer) {
      config.resolve = config.resolve || {};
      config.resolve.alias = {
        ...config.resolve.alias,
        "pdfjs-dist": false,
        "tesseract.js": false,
      };
    }
    return config;
  },
};

export default nextConfig;
