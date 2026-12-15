"use client";

import { useState, type FormEvent } from "react";
import { Copy, Plus } from "lucide-react";
import useSWR from "swr";
import Badge from "@/components/ui/Badge";
import Button from "@/components/ui/Button";
import Input from "@/components/ui/Input";

type TargetType = "SUBSCRIPTION" | "COURSE" | "FORMATION";

interface Target {
  id: string;
  type: TargetType;
  title: string;
}

interface Promotion {
  id: string;
  code: string;
  percentOff: number;
  maxUses: number;
  targetType: TargetType;
  targetTitle: string;
  redemptions: {
    stripeCheckoutSessionId: string;
    usedAt: string;
    user: { name: string | null; email: string } | null;
  }[];
}

interface PromotionsData {
  promotions: Promotion[];
  targets: Target[];
}

const apiUrl = "/api/admin/promotions";
const targetLabels = {
  COURSE: "Cours",
  FORMATION: "Formation",
};
const redemptionDate = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Europe/Paris",
});

function targetValue(target: Target) {
  return `${target.type}:${target.id}`;
}

function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const suffix = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `PROMO-${suffix.toUpperCase()}`;
}

async function fetchPromotions(url: string): Promise<PromotionsData> {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Impossible de charger les codes promo.");
  return response.json();
}

export default function AdminPromotionsPage() {
  const { data, isLoading, error: loadError, mutate } = useSWR<PromotionsData>(apiUrl, fetchPromotions);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const targets = data?.targets ?? [];
  const codes = data?.promotions ?? [];

  async function createPromotion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const target = targets.find((item) => targetValue(item) === values.get("target"));
    if (!target) return;

    setSaving(true);
    setError("");
    setNotice("");

    try {
      const enteredCode = String(values.get("code") ?? "").trim().toUpperCase();
      const code = enteredCode || generateCode();
      const codeInput = form.elements.namedItem("code");
      if (!enteredCode && codeInput instanceof HTMLInputElement) codeInput.value = code;
      const response = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code,
          percentOff: Number(values.get("percentOff")),
          maxUses: Number(values.get("maxUses")),
          targetType: target.type,
          targetId: target.id,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 409) void mutate();
        setError(result.error || "Impossible de créer le code promo.");
        return;
      }

      const promotion: Promotion = result.promotion;
      await mutate(
        (current) => current && {
          ...current,
          promotions: [promotion, ...current.promotions.filter((item) => item.id !== promotion.id)],
        },
        { revalidate: false },
      );
      form.reset();
      setNotice(`Le code ${promotion.code} a été créé.`);
    } catch {
      setError("Impossible de créer le code promo.");
    } finally {
      setSaving(false);
    }
  }

  async function copyPromoCode(code: string) {
    setError("");
    setNotice("");
    try {
      await navigator.clipboard.writeText(code);
      setNotice(`Code ${code} copié.`);
    } catch {
      setError("Impossible de copier le code automatiquement. Vous pouvez le sélectionner pour le copier.");
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="font-heading text-3xl font-bold text-heading">Codes promo</h1>

      {error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-700">
          {notice}
        </p>
      )}

      <section aria-labelledby="create-promotion" className="space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-6">
        <h2 id="create-promotion" className="font-heading text-xl font-bold text-heading">Créer un code</h2>
        <form onSubmit={createPromotion} className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <Input
              id="promo-code"
              name="code"
              label="Code (facultatif)"
              placeholder="Ex. YOGA20"
              minLength={3}
              maxLength={40}
              pattern="[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*"
              aria-describedby="promo-code-hint"
              autoComplete="off"
              spellCheck={false}
              disabled={saving}
            />
            <div className="space-y-1.5">
              <label htmlFor="promo-target" className="block text-sm font-medium text-heading">
                Abonnement, cours ou formation
              </label>
              <select
                id="promo-target"
                name="target"
                defaultValue=""
                aria-describedby="promo-target-hint"
                required
                disabled={saving || targets.length === 0}
                className="w-full rounded-xl border border-border bg-card px-4 py-2.5 text-text focus:border-button focus:outline-none focus:ring-2 focus:ring-button/30"
              >
                <option value="" disabled>Choisir une offre</option>
                <optgroup label="Abonnements">
                  {targets.filter((target) => target.type === "SUBSCRIPTION").map((target) => (
                    <option key={targetValue(target)} value={targetValue(target)}>{target.title}</option>
                  ))}
                </optgroup>
                <optgroup label="Cours à l’unité">
                  {targets.filter((target) => target.type === "COURSE").map((target) => (
                    <option key={targetValue(target)} value={targetValue(target)}>{target.title}</option>
                  ))}
                </optgroup>
                <optgroup label="Formations">
                  {targets.filter((target) => target.type === "FORMATION").map((target) => (
                    <option key={targetValue(target)} value={targetValue(target)}>{target.title}</option>
                  ))}
                </optgroup>
              </select>
            </div>
            <Input
              id="promo-percent"
              name="percentOff"
              label="Remise (%)"
              type="number"
              min={1}
              max={100}
              defaultValue={20}
              required
              disabled={saving}
            />
            <Input
              id="promo-max-uses"
              name="maxUses"
              label="Nombre maximal d’utilisations"
              type="number"
              min={1}
              max={2147483647}
              defaultValue={1}
              required
              disabled={saving}
            />
          </div>
          <p id="promo-code-hint" className="text-sm text-muted">
            Laissez le code vide pour le générer automatiquement.
          </p>
          <p id="promo-target-hint" className="text-sm text-muted">
            Les deux abonnements donnent accès à tous les cours inclus. La remise s’applique au premier mois ou à la première année. Le renouvellement est automatique au tarif habituel. Même avec 100 % de remise, une carte est requise.
          </p>
          {data && targets.length === 0 && (
            <p className="text-sm text-muted">Aucune offre disponible pour créer un code.</p>
          )}
          <Button type="submit" loading={saving} disabled={targets.length === 0}>
            <Plus aria-hidden="true" className="h-4 w-4" />
            Créer le code
          </Button>
        </form>
      </section>

      <section aria-labelledby="promotion-history" className="space-y-4">
        <h2 id="promotion-history" className="font-heading text-xl font-bold text-heading">Suivi des utilisations</h2>
        {isLoading && <p role="status" className="text-sm text-muted">Chargement des codes promo…</p>}
        {loadError && (
          <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-red-700">
            Impossible de charger les codes promo.
            <Button type="button" size="sm" variant="outline" onClick={() => void mutate()}>
              Réessayer
            </Button>
          </div>
        )}
        {data && codes.length === 0 && <p className="text-sm text-muted">Aucun code promo créé.</p>}
        {codes.map((promotion) => {
          const uses = promotion.redemptions.length;
          return (
            <article key={promotion.id} className="space-y-4 rounded-2xl border border-border bg-card p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h3 className="break-all font-mono font-semibold text-heading">{promotion.code}</h3>
                  <p className="text-sm text-muted">
                    {promotion.targetType !== "SUBSCRIPTION" && `${targetLabels[promotion.targetType]} · `}
                    {promotion.targetTitle} · −{promotion.percentOff} %
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={uses >= promotion.maxUses ? "warning" : "default"}>
                    {uses} / {promotion.maxUses} utilisations
                  </Badge>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Copier le code ${promotion.code}`}
                    onClick={() => void copyPromoCode(promotion.code)}
                  >
                    <Copy aria-hidden="true" className="h-4 w-4" />
                    Copier
                  </Button>
                </div>
              </div>
              {uses > 0 && (
                <details className="border-t border-border pt-3">
                  <summary className="cursor-pointer rounded-sm text-sm font-medium text-button focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-button">
                    Voir les utilisations
                  </summary>
                  <ul className="mt-2 divide-y divide-border">
                    {promotion.redemptions.map((redemption) => (
                      <li key={redemption.stripeCheckoutSessionId} className="flex flex-wrap items-start justify-between gap-1 py-2 text-sm">
                        <div className="min-w-0">
                          <p className="font-medium text-heading">
                            {redemption.user?.name || redemption.user?.email || "Compte supprimé"}
                          </p>
                          {redemption.user?.name && (
                            <p className="break-all text-muted">{redemption.user.email}</p>
                          )}
                        </div>
                        <time dateTime={redemption.usedAt} className="text-muted">
                          {redemptionDate.format(new Date(redemption.usedAt))}
                        </time>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </article>
          );
        })}
      </section>
    </div>
  );
}
