import { NextRequest, NextResponse } from "next/server";
import {
  clearAdminSessionCookie,
  createAdminSessionToken,
  setAdminSessionCookie,
  validateAdminCredentials,
  isAdminRequest,
  isAdminAuthConfigured,
} from "@/lib/admin-auth";

export async function GET(req: NextRequest) {
  return NextResponse.json({ authenticated: isAdminRequest(req), configured: isAdminAuthConfigured() });
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || !validateAdminCredentials(body.username, body.password)) {
    return NextResponse.json({ success: false, message: "Invalid username or password." }, { status: 401 });
  }
  try {
    const response = NextResponse.json({ success: true });
    setAdminSessionCookie(response, createAdminSessionToken());
    return response;
  } catch {
    return NextResponse.json({ success: false, message: "Admin authentication is not configured." }, { status: 503 });
  }
}

export async function DELETE() {
  const response = NextResponse.json({ success: true });
  clearAdminSessionCookie(response);
  return response;
}
