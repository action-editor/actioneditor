import React, { useCallback, useEffect, useId, useState } from "react";
import { Check, Copy } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { Button, Input, Label } from "@actioneditor/ui";

/**
 * Settings → Earnings: this
 * person's referral link on this site, what it has earned, and the PayPal
 * email the site owner pays them at. Read from /api/affiliates.
 */

type Status = "pending" | "payable" | "paid" | "reversed";

interface Referral {
  orderId: string;
  amount: number;
  percent: number;
  commission: number;
  createdAt: string;
  status: Status;
  payableFrom: string | null;
  paidOutAt: string | null;
}

interface Earnings {
  on: boolean;
  percent: number;
  holdDays: number;
  code: string | null;
  link: string | null;
  /** Each product's checkout page with this person's code on it. */
  products?: { name: string; amount: string; link: string }[];
  ownerCode: boolean;
  payoutEmail: string | null;
  totals: { pending: number; payable: number; paid: number; count: number };
  referred: number;
  referrals: Referral[];
  tablesMissing?: boolean;
}

type Load = { kind: "loading" } | { kind: "signedOut" } | { kind: "error" } | { kind: "ok"; data: Earnings };

export const EarningsPanel: React.FC = () => {
  const t = useTranslations("editorSettings.earnings");
  const tBuy = useTranslations("access.buy");
  const locale = useLocale();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [email, setEmail] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | string>("idle");
  const [copied, setCopied] = useState<string | null>(null);
  const emailId = useId();

  const reload = useCallback(async () => {
    try {
      const res = await fetch("/api/affiliates", { credentials: "same-origin" });
      if (res.status === 401) return setLoad({ kind: "signedOut" });
      if (!res.ok) return setLoad({ kind: "error" });
      const data = (await res.json()) as Earnings;
      setLoad({ kind: "ok", data });
      setEmail(data.payoutEmail ?? "");
    } catch {
      setLoad({ kind: "error" });
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const money = (n: number) => new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(n);
  const date = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(locale) : "");

  if (load.kind === "loading") return <p className="text-1 text-text-muted">{t("loading")}</p>;
  if (load.kind === "signedOut") return <p className="text-1 text-text-muted">{t("signedOut")}</p>;
  if (load.kind === "error") return <p role="alert" className="text-1 text-warning">{t("loadError")}</p>;
  const d = load.data;
  if (d.tablesMissing) return <p className="text-1 text-text-muted">{t("needsUpdate")}</p>;

  const saveEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveState("saving");
    const res = await fetch("/api/affiliates", {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ payoutEmail: email.trim() }),
    }).catch(() => null);
    if (res?.ok) setSaveState("saved");
    else setSaveState(((await res?.json().catch(() => null)) as { error?: string } | null)?.error ?? t("saveError"));
  };

  const copy = async (link: string) => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(link);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      // The link stays on screen to copy by hand.
    }
  };

  const statusText = (r: Referral) => {
    switch (r.status) {
      case "pending":
        return r.payableFrom ? t("statusPendingUntil", { date: date(r.payableFrom) }) : t("statusPending");
      case "payable":
        return t("statusPayable");
      case "paid":
        return t("statusPaid", { date: date(r.paidOutAt) });
      default:
        return t("statusReversed");
    }
  };

  const hasHistory = d.referrals.length > 0 || d.referred > 0;

  return (
    <div className="space-y-4 pb-4">
      <div>
        <h3 className="text-2 font-medium text-text-primary">{t("title")}</h3>
        <p className="text-1 text-text-muted mt-1">
          {d.on ? t("intro", { percent: d.percent, days: d.holdDays }) : hasHistory ? t("offWithHistory") : t("off")}
        </p>
      </div>

      {d.on && d.link ? (
        <div className="space-y-1">
          <Label>{t("link")}</Label>
          <div className="flex items-center gap-2">
            <Input readOnly value={d.link} onFocus={(e) => e.currentTarget.select()} aria-label={t("link")} />
            <Button variant="outline" size="sm" onClick={() => void copy(d.link ?? "")}>
              {copied === d.link ? <Check size={14} className="mr-1" /> : <Copy size={14} className="mr-1" />}
              {copied === d.link ? t("copied") : t("copy")}
            </Button>
          </div>
          <p className="text-1 text-text-muted">{t("anyPage", { code: d.code ?? "" })}</p>
        </div>
      ) : null}

      {d.on && d.products && d.products.length > 0 ? (
        <div className="space-y-1">
          <h4 className="text-1 font-medium text-text-primary">{tBuy("affiliateTitle")}</h4>
          <p className="text-1 text-text-muted">{tBuy("affiliateHint")}</p>
          <ul className="space-y-2">
            {d.products.map((p) => (
              <li key={p.link} className="space-y-1">
                <p className="text-1 text-text-secondary">
                  {p.name} · {money(Number(p.amount))}
                </p>
                <div className="flex items-center gap-2">
                  <Input readOnly value={p.link} onFocus={(e) => e.currentTarget.select()} aria-label={p.name} />
                  <Button variant="outline" size="sm" aria-label={tBuy("affiliateCopy", { name: p.name })} onClick={() => void copy(p.link)}>
                    {copied === p.link ? <Check size={14} className="mr-1" /> : <Copy size={14} className="mr-1" />}
                    {copied === p.link ? t("copied") : t("copy")}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {d.ownerCode && d.code ? (
        <p className="text-1 text-text-muted">{t("ownerCode", { code: d.code })}</p>
      ) : null}

      {d.on || hasHistory ? (
        <form className="space-y-1" onSubmit={(e) => void saveEmail(e)}>
          <Label htmlFor={emailId}>{t("payoutEmail")}</Label>
          <div className="flex items-center gap-2">
            <Input
              id={emailId}
              type="email"
              value={email}
              placeholder="you@example.com"
              onChange={(e) => {
                setEmail(e.target.value);
                setSaveState("idle");
              }}
            />
            <Button type="submit" size="sm" disabled={saveState === "saving"}>
              {t("save")}
            </Button>
          </div>
          <p role="status" className="text-1 text-text-muted">
            {saveState === "saved" ? t("saved") : saveState !== "idle" && saveState !== "saving" ? saveState : t("payoutHint")}
          </p>
        </form>
      ) : null}

      {hasHistory ? (
        <>
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-1">
            <div className="rounded border border-border p-2">
              <dt className="text-text-muted">{t("referred")}</dt>
              <dd className="text-2 text-text-primary">{d.referred}</dd>
            </div>
            <div className="rounded border border-border p-2">
              <dt className="text-text-muted">{t("pending")}</dt>
              <dd className="text-2 text-text-primary">{money(d.totals.pending)}</dd>
            </div>
            <div className="rounded border border-border p-2">
              <dt className="text-text-muted">{t("payable")}</dt>
              <dd className="text-2 text-text-primary">{money(d.totals.payable)}</dd>
            </div>
            <div className="rounded border border-border p-2">
              <dt className="text-text-muted">{t("paid")}</dt>
              <dd className="text-2 text-text-primary">{money(d.totals.paid)}</dd>
            </div>
          </dl>
          <div>
            <h4 className="text-1 font-medium text-text-primary">{t("sales")}</h4>
            {d.referrals.length === 0 ? (
              <p className="text-1 text-text-muted mt-1">{t("noSales")}</p>
            ) : (
              <ul className="mt-1 divide-y divide-border text-1">
                {d.referrals.map((r) => (
                  <li key={r.orderId} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
                    <span className="text-text-primary">
                      {t("sale", { date: date(r.createdAt), amount: money(r.amount), commission: money(r.commission), percent: r.percent })}
                    </span>
                    <span className="text-text-muted">{statusText(r)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
};
