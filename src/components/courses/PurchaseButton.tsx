"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Button from "@/components/ui/Button";
import Input from "@/components/ui/Input";

interface PurchaseButtonProps {
  type: "course" | "formation" | "subscription";
  itemId?: string;
  planId?: string;
  children: React.ReactNode;
  className?: string;
  variant?: "primary" | "outline" | "ghost";
  size?: "sm" | "md" | "lg";
}

export default function PurchaseButton({
  type,
  itemId,
  planId,
  children,
  className,
  variant = "primary",
  size = "lg",
}: PurchaseButtonProps) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  const promoInputId = useId();
  const promoDetails = useRef<HTMLDetailsElement>(null);
  const promoInput = useRef<HTMLInputElement>(null);
  const promoTargetId = type === "subscription" ? planId : itemId;
  const promoStorageKey = promoTargetId ? `purchase-promo:${type}:${promoTargetId}` : null;

  useEffect(() => {
    if (!promoStorageKey || !promoDetails.current || !promoInput.current) return;

    try {
      const savedCode = sessionStorage.getItem(promoStorageKey);
      if (savedCode) {
        promoDetails.current.open = true;
        promoInput.current.value = savedCode;
        sessionStorage.removeItem(promoStorageKey);
      }
    } catch {
      // The code can still be entered again if browser storage is unavailable.
    }
  }, [promoStorageKey]);

  const handlePurchase = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setError("");
    const promoCode = promoDetails.current?.open ? promoInput.current?.value.trim().toUpperCase() : undefined;

    try {
      const res = await fetch("/api/stripe/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type,
          ...(type === "subscription" ? { planId } : { courseId: itemId }),
          ...(promoCode ? { promoCode } : {}),
        }),
      });

      const data = await res.json();

      if (res.status === 401) {
        if (promoStorageKey && promoCode) {
          try {
            sessionStorage.setItem(promoStorageKey, promoCode);
          } catch {
            // Login still works if browser storage is unavailable.
          }
        }
        router.push(`/connexion?callbackUrl=${encodeURIComponent(window.location.pathname)}`);
        return;
      }

      if (!res.ok) {
        setError(data.error || "Une erreur est survenue");
        return;
      }

      if (data.url) {
        window.location.href = data.url;
      }
    } catch {
      setError("Une erreur est survenue");
    } finally {
      setLoading(false);
    }
  };

  return (
    <form onSubmit={handlePurchase}>
      {promoStorageKey && (
        <details ref={promoDetails} className="mb-3">
          <summary className="cursor-pointer rounded-sm text-sm font-medium text-button focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-button">
            J’ai un code promo
          </summary>
          <div className="mt-2">
            <Input
              ref={promoInput}
              id={promoInputId}
              label="Code promo"
              aria-describedby={`${promoInputId}-description`}
              autoComplete="off"
              spellCheck={false}
              maxLength={40}
              disabled={loading}
            />
            <p id={`${promoInputId}-description`} className="mt-1 text-sm text-muted">
              {type === "subscription"
                ? `Remise sur ${planId === "annual" ? "la première année" : "le premier mois"}. Renouvellement automatique au tarif habituel. Carte requise même à 0 €.`
                : "La remise s’affiche avant de confirmer le paiement."}
            </p>
          </div>
        </details>
      )}
      <Button
        type="submit"
        loading={loading}
        className={className}
        variant={variant}
        size={size}
      >
        {children}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-red-500 mt-2 text-center">{error}</p>
      )}
    </form>
  );
}
