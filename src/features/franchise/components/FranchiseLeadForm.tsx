import * as React from "react";
import { CheckCircle2 } from "lucide-react";
import { AppButton } from "@/shared/components/common/AppButton";
import { AppCard } from "@/shared/components/common/AppCard";
import { TextField } from "@/shared/components/common/TextField";
import { Text } from "@/shared/components/common/Text";
import {
  FRANCHISE_LIMITS,
  submitFranchiseLead,
  validateFranchiseLeadInput,
  type FranchiseLeadReceipt,
} from "../services/franchiseService";

interface FranchiseLeadFormProps {
  initialName?: string;
  initialPhone?: string;
  onDone?: () => void;
}

export function FranchiseLeadForm({
  initialName = "",
  initialPhone = "",
  onDone,
}: FranchiseLeadFormProps) {
  const [name, setName] = React.useState(initialName);
  const [phone, setPhone] = React.useState(initialPhone);
  const [city, setCity] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [receipt, setReceipt] = React.useState<FranchiseLeadReceipt | null>(null);
  const submittingRef = React.useRef(false);
  const messageId = React.useId();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;

    const input = { name, phone, city, message };
    const localError = validateFranchiseLeadInput(input);
    if (localError) {
      setError(localError);
      return;
    }

    setError(null);
    setBusy(true);
    submittingRef.current = true;
    try {
      const res = await submitFranchiseLead(input);
      if (!res.success) {
        setError(res.error.message);
        return;
      }
      setReceipt(res.data);
    } finally {
      submittingRef.current = false;
      setBusy(false);
    }
  };

  if (receipt) {
    return (
      <AppCard padded className="space-y-4">
        <div role="status" aria-live="polite" className="space-y-2">
          <div className="flex items-center gap-2 text-success">
            <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden />
            <Text as="h2" variant="titleMedium">
              Enquiry received
            </Text>
          </div>
          <Text variant="bodyMedium" tone="secondary">
            Your franchise enquiry has been recorded. Save the reference ID below for your records.
          </Text>
          <div className="rounded-[var(--radius-medium)] border border-divider bg-bg-secondary px-3 py-2.5">
            <Text variant="caption" tone="secondary">
              Request ID
            </Text>
            <p className="mt-0.5 font-mono text-sm font-semibold text-text-primary break-all">
              {receipt.requestId}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row">
          <AppButton
            type="button"
            variant="outlined"
            fullWidth
            onClick={() => {
              setReceipt(null);
              setCity("");
              setMessage("");
              setError(null);
            }}
          >
            Submit another enquiry
          </AppButton>
          {onDone && (
            <AppButton type="button" fullWidth onClick={onDone}>
              Back to profile
            </AppButton>
          )}
        </div>
      </AppCard>
    );
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-4">
      <Text variant="bodyMedium" tone="secondary">
        Share your contact details and preferred city. Our team will review your enquiry.
      </Text>

      <TextField
        label="Full name"
        value={name}
        onChange={(e) => setName(e.target.value)}
        autoComplete="name"
        maxLength={FRANCHISE_LIMITS.nameMax}
        required
      />

      <TextField
        label="Phone number"
        type="tel"
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
        autoComplete="tel"
        maxLength={FRANCHISE_LIMITS.phoneMax}
        placeholder="+91 98765 43210"
        required
      />

      <TextField
        label="Preferred city"
        value={city}
        onChange={(e) => setCity(e.target.value)}
        autoComplete="address-level2"
        maxLength={FRANCHISE_LIMITS.cityMax}
        placeholder="e.g. Ahmedabad"
        required
      />

      <div className="flex flex-col gap-1">
        <label htmlFor={messageId} className="type-label-large text-text-secondary">
          Message (optional)
        </label>
        <textarea
          id={messageId}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          maxLength={FRANCHISE_LIMITS.messageMax}
          rows={4}
          placeholder="Tell us about your preferred area or prior food business experience."
          className="w-full rounded-[var(--radius-medium)] border-[1.5px] border-divider bg-surface px-4 py-3 type-body-large text-text-primary placeholder:text-text-placeholder outline-none transition-colors focus:border-primary"
        />
        <span className="type-caption text-right text-text-secondary">
          {message.length}/{FRANCHISE_LIMITS.messageMax}
        </span>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-[var(--radius-medium)] border border-error/40 bg-error/10 px-3.5 py-2.5"
        >
          <Text variant="bodyMedium" tone="error">
            {error}
          </Text>
        </div>
      )}

      <AppButton type="submit" fullWidth loading={busy} disabled={busy}>
        Submit enquiry
      </AppButton>
    </form>
  );
}
