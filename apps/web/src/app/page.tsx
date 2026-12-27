"use client";

import React, { useEffect, useState } from "react";
import type { UserProfile } from "@twiggy/shared";
import { api, type AuthResponse } from "@/lib/api";
import { AuthGate } from "@/components/AuthGate";
import { GenieWorkspace } from "@/components/GenieWorkspace";

const TOKEN_KEY = "twiggy_genie_token";

export default function HomePage() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    const saved = typeof window !== "undefined" ? localStorage.getItem(TOKEN_KEY) : null;
    if (!saved) {
      setChecking(false);
      return;
    }
    api
      .me(saved)
      .then((res) => {
        setToken(saved);
        setUser(res.user);
      })
      .catch(() => {
        localStorage.removeItem(TOKEN_KEY);
      })
      .finally(() => setChecking(false));
  }, []);

  function handleAuth(auth: AuthResponse) {
    localStorage.setItem(TOKEN_KEY, auth.token);
    setToken(auth.token);
    setUser(auth.user);
  }

  function handleLogout() {
    localStorage.removeItem(TOKEN_KEY);
    setToken(null);
    setUser(null);
  }

  if (checking) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-[var(--bg)] text-[var(--muted)] text-sm">
        Loading Twiggy Genie...
      </div>
    );
  }

  if (!token || !user) {
    return <AuthGate onAuthenticated={handleAuth} />;
  }

  return (
    <GenieWorkspace
      token={token}
      user={user}
      onLogout={handleLogout}
      onUserUpdated={(updated) => setUser(updated)}
    />
  );
}

