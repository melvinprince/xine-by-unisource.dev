import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { users, siteInvites, userSites } from "@/lib/db/schema";
import { and, eq, gt, sql } from "drizzle-orm";
import { hashSync } from "bcryptjs";
import { createHmac } from "crypto";
import { registerSchema, validateOrThrow } from "@/lib/validation";
import { getClientIp } from "@/lib/client-ip";
import { getSessionSecret } from "@/lib/session-secret";
import { getRegistrationMode } from "@/lib/registration";

const COOKIE_NAME = "analytics_session";
const COOKIE_MAX_AGE = 60 * 60 * 24; // 1 day

// Per-IP limit on registration attempts (in-memory, per process).
const REGISTER_MAX_PER_IP = 10;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const registerLog = new Map<string, { count: number; windowStart: number }>();

function isRegisterRateLimited(ip: string): boolean {
  if (!ip) return false;
  const now = Date.now();
  const entry = registerLog.get(ip);
  if (!entry || now - entry.windowStart > REGISTER_WINDOW_MS) {
    if (registerLog.size >= 10_000) registerLog.clear();
    registerLog.set(ip, { count: 1, windowStart: now });
    return false;
  }
  entry.count++;
  return entry.count > REGISTER_MAX_PER_IP;
}

function createSessionToken(userId: string, secret: string): string {
  const timestamp = Date.now().toString();
  const signature = createHmac("sha256", secret)
    .update(`${userId}:${timestamp}`)
    .digest("hex");
  return `${userId}:${timestamp}.${signature}`;
}

async function isFirstUser(): Promise<boolean> {
  const rows = await db.select({ n: sql<number>`count(*)::int` }).from(users);
  return (rows[0]?.n ?? 0) === 0;
}

class RegistrationError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

/**
 * Tells the register page what to show. Returns only the effective policy,
 * never whether any user exists beyond what "open" already implies.
 */
export async function GET() {
  try {
    const mode = getRegistrationMode();
    const bootstrap = mode !== "open" && (await isFirstUser());
    return NextResponse.json(
      { mode: bootstrap ? "open" : mode },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("Register mode error:", error);
    return NextResponse.json({ mode: "closed" }, { status: 200 });
  }
}

export async function POST(request: NextRequest) {
  try {
    if (isRegisterRateLimited(getClientIp(request))) {
      return NextResponse.json(
        { error: "Too many registration attempts. Please try again later." },
        { status: 429 }
      );
    }

    const secret = getSessionSecret();
    if (!secret) {
      return NextResponse.json(
        { error: "Registration is unavailable: the server is misconfigured." },
        { status: 503 }
      );
    }

    const mode = getRegistrationMode();
    // A fresh install (no users yet) may always create its first account,
    // which becomes the platform admin.
    const bootstrap = await isFirstUser();

    if (!bootstrap && mode === "closed") {
      return NextResponse.json(
        { error: "Registration is closed", registrationClosed: true },
        { status: 403 }
      );
    }

    const body = await request.json();
    const data = validateOrThrow(registerSchema, body);
    const email = data.email.trim();
    const emailLower = email.toLowerCase();
    const inviteToken = data.token?.trim() || "";

    if (!bootstrap && mode === "invite_only" && !inviteToken) {
      return NextResponse.json(
        { error: "Registration is by invitation only", inviteRequired: true },
        { status: 403 }
      );
    }

    // Check if user already exists
    const existing = await db
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${emailLower}`)
      .limit(1);

    if (existing.length > 0) {
      return NextResponse.json(
        { error: "User with this email already exists" },
        { status: 400 }
      );
    }

    const hashedPassword = hashSync(data.password, 10);

    const newUser = await db.transaction(async (tx) => {
      // An invite is claimed only by presenting its token (which was emailed
      // to the invited address), never by matching the email alone. Deleting
      // it in the same statement makes it single-use.
      let invite: { site_id: string; role: string } | undefined;
      if (inviteToken) {
        const claimed = await tx
          .delete(siteInvites)
          .where(
            and(
              eq(siteInvites.token, inviteToken),
              gt(siteInvites.expires_at, new Date()),
              sql`lower(${siteInvites.email}) = ${emailLower}`
            )
          )
          .returning({ site_id: siteInvites.site_id, role: siteInvites.role });
        invite = claimed[0];
        if (!invite) {
          throw new RegistrationError("This invitation is invalid or has expired.", 403);
        }
      }

      const created = await tx
        .insert(users)
        .values({
          email,
          name: data.name,
          password_hash: hashedPassword,
          role: bootstrap ? "admin" : "user",
          is_active: true,
        })
        .returning();
      const user = created[0];

      if (invite) {
        await tx.insert(userSites).values({
          user_id: user.id,
          site_id: invite.site_id,
          role: invite.role as "owner" | "editor" | "viewer",
        });
      }
      return user;
    });

    const token = createSessionToken(newUser.id, secret);

    const response = NextResponse.json(
      {
        success: true,
        user: { id: newUser.id, email: newUser.email, name: newUser.name, role: newUser.role }
      },
      { status: 201 }
    );

    response.cookies.set(COOKIE_NAME, token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: COOKIE_MAX_AGE,
      path: "/",
    });

    return response;
  } catch (error) {
    if (error instanceof RegistrationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error("Register error:", error);
    if (error instanceof Error && error.name === "ValidationError") {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
