"use client";

import React, { useState } from "react";
import { CITIES } from "@twiggy/shared";
import { ArrowRight, ShieldCheck, Sparkles, UtensilsCrossed } from "lucide-react";
import { API_URL, api, type AuthResponse } from "@/lib/api";

export function AuthGate({ onAuthenticated }: { onAuthenticated: (auth: AuthResponse) => void }) {
  const [mode, setMode] = useState<"login" | "signup">("signup");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [city, setCity] = useState<string>("Bengaluru");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const auth =
        mode === "signup"
          ? await api.signup({
              email,
              password,
              name: name || email.split("@")[0],
              diet: "nonveg",
              allergens: [],
              budget: 600,
              city,
            })
          : await api.login(email, password);
      onAuthenticated(auth);
    } catch (err) {
      const offline =
        err instanceof TypeError || (err instanceof Error && err.message === "Failed to fetch");
      setError(
        offline
          ? `Cannot reach the API at ${API_URL}. Start it with npm run dev:server, then try again.`
          : err instanceof Error
            ? err.message
            : "Authentication failed.",
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="min-h-dvh bg-[var(--bg)] px-4 py-6 sm:px-8 lg:py-10">
      <div className="mx-auto grid min-h-[calc(100dvh-5rem)] max-w-6xl items-center gap-8 lg:grid-cols-[1.05fr_0.95fr] lg:gap-14">
        <section className="relative hidden min-h-[700px] overflow-hidden rounded-[2rem] bg-[var(--brand-wash)] p-10 lg:flex lg:flex-col">
          <div className="flex items-center gap-3">
            <div className="grid h-11 w-11 place-items-center rounded-2xl bg-orange-700 text-white shadow-lg shadow-orange-900/10">
              <UtensilsCrossed className="h-5 w-5" aria-hidden="true" />
            </div>
            <span className="text-xl font-extrabold tracking-tight text-[var(--brand-ink)]">twiggy</span>
          </div>
          <div className="relative z-10 mt-16 max-w-md">
            <span className="inline-flex items-center gap-2 rounded-full border border-orange-200 bg-white/75 px-3 py-1.5 text-xs font-semibold text-orange-800">
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              Your personal food companion
            </span>
            <h1 className="mt-5 text-5xl font-extrabold leading-[1.08] tracking-tight text-[var(--brand-ink)]">
              Big cravings.
              <br />
              Better choices.
            </h1>
            <p className="mt-4 max-w-sm text-base leading-7 text-[var(--brand-copy)]">
              Find food worth looking forward to, with the ingredients and dietary details made clear.
            </p>
          </div>
          <div className="relative -top-8 mt-auto grid h-60 w-full max-w-[24rem] grid-cols-[1.1fr_0.9fr] grid-rows-[minmax(0,1fr)] gap-3 self-end pt-8">
            <img
              src={`${API_URL}/food-classification-images/masala_dosa/001.jpg`}
              alt="Golden masala dosa"
              className="h-full min-h-0 w-full rounded-[1.75rem] object-cover shadow-xl"
            />
            <div className="grid min-h-0 grid-rows-2 gap-3">
              <img
                src={`${API_URL}/food-classification-images/burger/001.jpg`}
                alt="Freshly prepared burger"
                className="h-full min-h-0 w-full rounded-[1.5rem] object-cover shadow-lg"
              />
              <img
                src="/ice-cream.jpg"
                alt="Ice cream with colorful toppings"
                className="h-full min-h-0 w-full rounded-[1.5rem] object-cover shadow-lg"
              />
            </div>
          </div>
          <div className="relative z-10 mt-4 flex items-center gap-2 text-sm font-medium text-[var(--brand-caption)]">
            <ShieldCheck className="h-4 w-4 text-emerald-700" aria-hidden="true" />
            Dietary and ingredient checks built into every order
          </div>
        </section>

        <section className="mx-auto w-full max-w-md">
          <div className="mb-7 flex items-center gap-3 lg:hidden">
            <div className="grid h-11 w-11 place-items-center rounded-2xl bg-orange-700 text-white shadow-lg shadow-orange-900/10">
              <UtensilsCrossed className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <div className="text-lg font-extrabold tracking-tight text-[var(--text)]">twiggy</div>
              <div className="text-xs text-[var(--muted)]">Good food, thoughtfully chosen</div>
            </div>
          </div>

          <div className="rounded-[1.75rem] border border-[var(--border)] bg-white p-6 shadow-[0_24px_70px_-40px_rgba(74,45,24,0.3)] sm:p-8">
            <div className="mb-6">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-orange-50 px-3 py-1.5 text-xs font-semibold text-orange-800">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                A more thoughtful way to order
              </span>
              <h2 className="mt-4 text-2xl font-bold tracking-tight text-[var(--text)]">
                {mode === "signup" ? "Make yourself at home." : "Welcome back."}
              </h2>
              <p className="mt-1.5 text-sm leading-6 text-[var(--muted)]">
                {mode === "signup"
                  ? "Create an account to explore restaurants and order with confidence."
                  : "Sign in to pick up where your next meal begins."}
              </p>
            </div>

            <div className="mb-6 grid grid-cols-2 gap-1 rounded-xl bg-[var(--surface-2)] p-1">
              <button
                type="button"
                onClick={() => {
                  setMode("signup");
                  setError(null);
                }}
                className={`min-h-11 rounded-lg text-sm font-semibold transition cursor-pointer ${
                  mode === "signup"
                    ? "bg-white text-[var(--text)] shadow-sm"
                    : "text-[var(--muted)] hover:text-[var(--text)]"
                }`}
              >
                Create account
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("login");
                  setError(null);
                }}
                className={`min-h-11 rounded-lg text-sm font-semibold transition cursor-pointer ${
                  mode === "login"
                    ? "bg-white text-[var(--text)] shadow-sm"
                    : "text-[var(--muted)] hover:text-[var(--text)]"
                }`}
              >
                Sign in
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              {mode === "signup" && (
                <div>
                  <label htmlFor="auth-name" className="mb-1.5 block text-sm font-semibold text-[var(--text-secondary)]">
                    Your name
                  </label>
                  <input
                    id="auth-name"
                    type="text"
                    autoComplete="name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Aarav Sharma"
                    className="h-12 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-soft)] px-3.5 text-base text-[var(--text)] placeholder:text-stone-600 focus:border-orange-500 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label htmlFor="auth-email" className="mb-1.5 block text-sm font-semibold text-[var(--text-secondary)]">
                  Email address
                </label>
                <input
                  id="auth-email"
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  className="h-12 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-soft)] px-3.5 text-base text-[var(--text)] placeholder:text-stone-600 focus:border-orange-500 focus:outline-none"
                />
              </div>

              <div>
                <label htmlFor="auth-password" className="mb-1.5 block text-sm font-semibold text-[var(--text-secondary)]">
                  Password
                </label>
                <input
                  id="auth-password"
                  type="password"
                  required
                  minLength={6}
                  autoComplete={mode === "signup" ? "new-password" : "current-password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={mode === "login" ? "Enter your password" : "At least 6 characters"}
                  className="h-12 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-soft)] px-3.5 text-base text-[var(--text)] placeholder:text-stone-600 focus:border-orange-500 focus:outline-none"
                />
              </div>

              {mode === "signup" && (
                <div>
                  <label htmlFor="auth-city" className="mb-1.5 block text-sm font-semibold text-[var(--text-secondary)]">
                    Delivering to
                  </label>
                  <select
                    id="auth-city"
                    value={city}
                    onChange={(e) => setCity(e.target.value)}
                    className="h-12 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-soft)] px-3 text-base text-[var(--text)] focus:border-orange-500 focus:outline-none"
                  >
                    {CITIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {error && (
                <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-3 text-sm text-red-800">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-orange-700 px-4 text-sm font-bold text-white transition hover:bg-orange-800 cursor-pointer disabled:opacity-50"
              >
                {loading ? "Please wait..." : mode === "signup" ? "Create my account" : "Sign in"}
                {!loading && <ArrowRight className="h-4 w-4" aria-hidden="true" />}
              </button>
            </form>

            <div className="mt-6 flex items-start gap-2.5 border-t border-[var(--border)] pt-5 text-xs leading-5 text-[var(--muted)]">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" aria-hidden="true" />
              <span>Prices, restaurant availability, and dietary safety are verified before checkout.</span>
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
