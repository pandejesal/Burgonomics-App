import * as React from "react";
import { toast } from "sonner";
import { AppButton } from "@/shared/components/common/AppButton";
import { TextField } from "@/shared/components/common/TextField";
import { Text } from "@/shared/components/common/Text";
import { cn } from "@/lib/utils";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import { toUserMessage } from "@/core/errors/userMessages";
import { isSyntheticEmail, useProfileStore } from "@/features/profile/state/profileStore";
import { PhoneChangeModal } from "@/features/profile/components/PhoneChangeModal";
import { fetchWithTimeout } from "@/core/network/fetchWithTimeout";
import { FunctionsBaseNotConfiguredError, functionsApiRoot } from "@/core/config/functionsBase";
import { identityMismatch, IDENTITY_CHANGED_MESSAGE } from "@/features/auth/utils/identityFence";
import type { Gender, UserProfile } from "@/features/profile/models";

const GENDERS: Array<{ value: Gender; label: string }> = [
  { value: "male", label: "Male" },
  { value: "female", label: "Female" },
  { value: "other", label: "Other" },
  { value: "prefer_not_to_say", label: "Prefer not to say" },
];

interface Props {
  profile: UserProfile;
  onCancel: () => void;
  onSaved: () => void;
}

/**
 * P-74: `dateOfBirth` is server-owned and write-once (Firestore rules deny
 * client writes on `users/{uid}` and `customers/{uid}`). The only write path is
 * `POST /auth/dateOfBirth`; errors are surfaced honestly from the server.
 */
async function postDateOfBirthToServer(
  dateOfBirth: string,
): Promise<{ ok: true } | { ok: false; message: string; alreadySet?: boolean }> {
  try {
    const { auth, getAppCheckToken } = await import("@/core/config/firebase");
    const { appConfig } = await import("@/core/config/env");
    const user = auth.currentUser;
    if (!user) {
      return { ok: false, message: "Please sign in again to save your date of birth." };
    }
    if (identityMismatch(user.uid)) {
      return { ok: false, message: IDENTITY_CHANGED_MESSAGE };
    }

    // Fail closed BEFORE App Check when this build has no Functions base URL.
    const apiBase = functionsApiRoot(appConfig.integrations.paymentsApiBaseUrl);
    const token = await user.getIdToken(true);
    const appCheckToken = await getAppCheckToken();

    const res = await fetchWithTimeout(`${apiBase}/auth/dateOfBirth`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        ...(appCheckToken ? { "X-Firebase-AppCheck": appCheckToken } : {}),
      },
      body: JSON.stringify({ dateOfBirth }),
    });

    const text = await res.text().catch(() => "");
    let body: { code?: string; error?: string; success?: unknown; dateOfBirth?: unknown } | null =
      null;
    try {
      const parsed = JSON.parse(text);
      body = parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      body = null;
    }

    if (!res.ok) {
      if (res.status === 409 || body?.code === "DOB_ALREADY_SET") {
        return {
          ok: false,
          alreadySet: true,
          message: body?.error || "Your date of birth is already set and can't be changed.",
        };
      }
      if (res.status === 401) {
        return { ok: false, message: "Please sign in again to save your date of birth." };
      }
      if (res.status === 429 || body?.code === "RATE_LIMITED") {
        return { ok: false, message: "Too many attempts. Please wait a bit and try again." };
      }
      return {
        ok: false,
        message:
          (typeof body?.error === "string" && body.error.trim()) ||
          "We couldn't save your date of birth right now. Please try again.",
      };
    }

    if (body?.success !== true || body.dateOfBirth !== dateOfBirth) {
      return {
        ok: false,
        message: "Date of birth could not be confirmed by the server. Please try again.",
      };
    }
    return { ok: true };
  } catch (err: unknown) {
    if (err instanceof FunctionsBaseNotConfiguredError) {
      return {
        ok: false,
        message: "Saving a date of birth isn't available on this build. Please contact support.",
      };
    }
    return {
      ok: false,
      message: "We couldn't reach the server to save your date of birth. Please try again.",
    };
  }
}

function formatPhoneDisplay(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  const local =
    digits.length === 12 && digits.startsWith("91")
      ? digits.slice(2)
      : digits.length === 11 && digits.startsWith("0")
        ? digits.slice(1)
        : digits;
  return local.length === 10 ? `+91 ${local}` : raw;
}

export function EditProfileForm({ profile, onCancel, onSaved }: Props) {
  const [fullName, setFullName] = React.useState(profile.fullName ?? "");
  const [phone, setPhone] = React.useState(profile.phone);
  const [phoneModalOpen, setPhoneModalOpen] = React.useState(false);
  // Prefill only a real, customer-visible address (`?? ""` covers null and
  // absent); a synthetic `<phone>@burgonomics.in` value is never shown as
  // if the customer entered it.
  const [email, setEmail] = React.useState(
    profile.email && !isSyntheticEmail(profile.email) ? profile.email : "",
  );
  const [dateOfBirth, setDateOfBirth] = React.useState(profile.dateOfBirth ?? "");
  const [gender, setGender] = React.useState<Gender | undefined>(profile.gender);

  // Re-sync when the async profile refresh lands after mount (the form
  // otherwise keeps showing the stale bootstrap snapshot forever). Field
  // identity is the profile's values, so unrelated parent re-renders with
  // the same profile do not reset in-progress edits.
  const syncedProfileRef = React.useRef(profile);
  React.useEffect(() => {
    const previous = syncedProfileRef.current;
    if (
      previous.id === profile.id &&
      previous.fullName === profile.fullName &&
      previous.email === profile.email &&
      previous.dateOfBirth === profile.dateOfBirth &&
      previous.gender === profile.gender &&
      previous.phone === profile.phone
    ) {
      return;
    }
    syncedProfileRef.current = profile;
    setFullName(profile.fullName ?? "");
    setEmail(profile.email && !isSyntheticEmail(profile.email) ? profile.email : "");
    setDateOfBirth(profile.dateOfBirth ?? "");
    setGender(profile.gender);
    setPhone(profile.phone);
  }, [profile]);

  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  // Set after a successful server write in this mount, so the field becomes
  // read-only immediately and a partial-retry never re-POSTs the DOB.
  const [dobSavedLocally, setDobSavedLocally] = React.useState(false);
  const isDobReadOnly = Boolean(profile.dateOfBirth?.trim()) || dobSavedLocally;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const trimmedDob = dateOfBirth.trim();

    if (!isDobReadOnly && trimmedDob) {
      const dobRes = await postDateOfBirthToServer(trimmedDob);
      if (!dobRes.ok) {
        if (dobRes.alreadySet) {
          setDobSavedLocally(true);
          await profileRepository.refresh();
        }
        setBusy(false);
        setError(dobRes.message);
        return;
      }
      setDobSavedLocally(true);
      // Refresh the profile store so navigating back shows the persisted DOB.
      await profileRepository.refresh();
    }

    const typedEmail = email.trim();
    // Email tri-state — never "": a typed address sets it, a synthetic one
    // (typed or still stored) is erased with null, empty means untouched.
    let emailValue: string | null | undefined;
    if (typedEmail) emailValue = isSyntheticEmail(typedEmail) ? null : typedEmail;
    else emailValue = isSyntheticEmail(profile.email) ? null : undefined;
    // DOB is NEVER sent through the Firestore profile update — it is
    // server-owned and already persisted via /auth/dateOfBirth above.
    const res = await profileRepository.update({
      fullName: fullName.trim(),
      email: emailValue,
      dateOfBirth: undefined,
      gender,
    });
    setBusy(false);
    if (!res.success) {
      // P1-14: only `profileService`'s curated codes pass through verbatim
      // (INVALID_PROFILE: "Enter a valid email address."; UNAUTHORIZED).
      // SERVER_ERROR appends the raw Firestore message, so every other code
      // is logged and mapped instead.
      const curated = res.error.code === "INVALID_PROFILE" || res.error.code === "UNAUTHORIZED";
      if (!curated) console.error("[profile] update failed:", res.error);
      setError(curated ? res.error.message : toUserMessage(res));
      return;
    }
    onSaved();
  };

  const handlePhoneChangeSuccess = (newPhoneE164: string) => {
    setPhone(newPhoneE164);
    setPhoneModalOpen(false);
    // Server already committed `users/{uid}.phone`; mirror it locally so the
    // edit field, profile store and auth snapshot all show it immediately
    // without writing `users/{uid}.phone` from the client.
    const profileStore = useProfileStore.getState();
    if (profileStore.profile && profileStore.profile.id === profile.id) {
      useProfileStore.setState({
        profile: { ...profileStore.profile, phone: newPhoneE164 },
      });
    }
    void import("@/features/auth/state/authStore")
      .then(({ useAuthStore }) => {
        const authState = useAuthStore.getState();
        if (authState.user && authState.user.id === profile.id) {
          useAuthStore.setState({ user: { ...authState.user, phone: newPhoneE164 } });
        }
      })
      .catch(() => {});
    toast.success("Mobile number updated");
  };

  return (
    <>
      <form onSubmit={submit} className="space-y-4">
        {/* Photo placeholder — honest static note (no fake upload affordance) */}
        <div className="flex items-center gap-3">
          <div
            aria-hidden
            className="grid h-16 w-16 place-items-center rounded-full bg-primary/10 text-primary-text type-headline-medium font-semibold"
          >
            {(fullName || profile.phone)
              .split(" ")
              .map((s) => s[0])
              .filter(Boolean)
              .slice(0, 2)
              .join("")
              .toUpperCase()}
          </div>
          <div className="flex-1">
            <Text variant="titleMedium">Profile photo</Text>
            <Text variant="caption" tone="secondary">
              Profile photo upload isn't available in the app.
            </Text>
          </div>
        </div>

        <TextField
          label="Full name"
          value={fullName}
          onChange={(e) => setFullName(e.target.value)}
          autoComplete="name"
          required
        />

        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <TextField
              label="Mobile number"
              value={formatPhoneDisplay(phone)}
              readOnly
              helper="Verify a new number with an OTP to change it."
            />
          </div>
          <AppButton
            type="button"
            variant="outlined"
            size="sm"
            className="mt-7 shrink-0"
            disabled={busy}
            onClick={() => setPhoneModalOpen(true)}
          >
            Change
          </AppButton>
        </div>

        <TextField
          label="Email"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          autoComplete="email"
          placeholder="you@example.com"
        />

        <TextField
          label={isDobReadOnly ? "Date of birth" : "Date of birth (optional)"}
          type="date"
          value={dateOfBirth}
          readOnly={isDobReadOnly}
          onChange={isDobReadOnly ? undefined : (e) => setDateOfBirth(e.target.value)}
          helper={
            isDobReadOnly
              ? "Your date of birth can't be changed once it's set."
              : "Once set, your date of birth can't be changed."
          }
        />

        <fieldset>
          <legend className="type-label-large mb-2 text-text-secondary">Gender (optional)</legend>
          <div className="grid grid-cols-2 gap-2">
            {GENDERS.map((opt) => {
              const active = gender === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setGender(active ? undefined : opt.value)}
                  aria-pressed={active}
                  className={cn(
                    "min-h-11 rounded-full border px-3 type-label-large transition-colors",
                    active
                      ? "border-primary bg-primary/10 text-primary-text"
                      : "border-divider text-text-secondary hover:border-primary/40",
                  )}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </fieldset>

        {error && (
          <div role="alert">
            <Text variant="bodyMedium" tone="error">
              {error}
            </Text>
          </div>
        )}

        {/* Thumb-reach action bar: Save stays visible while editing. */}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sticky bottom-0 bg-background/95 backdrop-blur-sm pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))]">
          <AppButton type="button" variant="outlined" fullWidth onClick={onCancel}>
            Cancel
          </AppButton>
          <AppButton type="submit" fullWidth loading={busy}>
            Save changes
          </AppButton>
        </div>
      </form>
      <PhoneChangeModal
        isOpen={phoneModalOpen}
        currentPhone={phone}
        onClose={() => setPhoneModalOpen(false)}
        onSuccess={handlePhoneChangeSuccess}
      />
    </>
  );
}
