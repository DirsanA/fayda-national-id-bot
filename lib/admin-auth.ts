import { createHmac, timingSafeEqual } from "crypto";
import type { NextRequest, NextResponse } from "next/server";

export const ADMIN_SESSION_COOKIE = "national_id_admin_session";
const SESSION_SECONDS = 8 * 60 * 60;

const ADMIN_SECRET = "danuhd";
const ADMIN_USERNAME = "danuhd";
const ADMIN_PASSWORD = "danuhd";

function adminSecret() {
  return ADMIN_SECRET;
}

function adminUsername() {
  return ADMIN_USERNAME;
}

function adminPassword() {
  return ADMIN_PASSWORD;
}

export function isAdminAuthConfigured() {
  return Boolean(adminSecret() && adminUsername() && adminPassword());
}

function signature(expiresAt: string, secret: string) {
  return createHmac("sha256", secret).update(`admin:${expiresAt}`).digest("hex");
}

export function validateAdminCredentials(username: unknown, password: unknown) {
  const secret = adminSecret();
  if (typeof username !== "string" || typeof password !== "string") return false;
  const expectedUser = adminUsername();
  const expectedPassword = adminPassword();
  const safeEqual = (left: string, right: string) => {
    const a = Buffer.from(left);
    const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  return safeEqual(username, expectedUser) && safeEqual(password, expectedPassword);
}

export function createAdminSessionToken(now = Date.now()) {
  const secret = adminSecret();
  if (!secret) throw new Error("ADMIN_SECRET is not configured.");
  const expiresAt = String(Math.floor(now / 1000) + SESSION_SECONDS);
  return `${expiresAt}.${signature(expiresAt, secret)}`;
}

export function isAdminRequest(req: NextRequest, now = Date.now()) {
  const secret = adminSecret();
  const token = req.cookies.get(ADMIN_SESSION_COOKIE)?.value || "";
  const [expiresAt, suppliedSignature, extra] = token.split(".");
  if (!secret || !expiresAt || !suppliedSignature || extra || !/^\d+$/.test(expiresAt)) return false;
  if (Number(expiresAt) <= Math.floor(now / 1000)) return false;
  const expected = signature(expiresAt, secret);
  const a = Buffer.from(suppliedSignature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function setAdminSessionCookie(res: NextResponse, token: string) {
  res.cookies.set(ADMIN_SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: SESSION_SECONDS,
  });
}

export function clearAdminSessionCookie(res: NextResponse) {
  res.cookies.set(ADMIN_SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
}
