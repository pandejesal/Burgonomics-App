import * as React from "react";
import { AppButton } from "@/shared/components/common/AppButton";
import { TextField } from "@/shared/components/common/TextField";
import { Text } from "@/shared/components/common/Text";
import { cn } from "@/lib/utils";
import { profileRepository } from "@/features/profile/repositories/ProfileRepository";
import { toUserMessage } from "@/core/errors/userMessages";
import { isSyntheticEmail } from "@/features/profile/state/profileStore";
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

export function EditProfileForm({ profile, onCancel, onSaved }: Props) {
  const [fullName, setFullName] = React.useState(profile.fullName ?? "");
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
      previous.gender === profile.gender
    ) {
      return;
    }
    syncedProfileRef.current = profile;
    setFullName(profile.fullName ?? "");
    setEmail(profile.email && !isSyntheticEmail(profile.email) ? profile.email : "");
    setDateOfBirth(profile.dateOfBirth ?? "");
    setGender(profile.gender);
  }, [profile]);

  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    const typedEmail = email.trim();
    // Email tri-state — never "": a typed address sets it, a synthetic one
    // (typed or still stored) is erased with null, empty means untouched.
    let emailValue: string | null | undefined;
    if (typedEmail) emailValue = isSyntheticEmail(typedEmail) ? null : typedEmail;
    else emailValue = isSyntheticEmail(profile.email) ? null : undefined;
    const res = await profileRepository.update({
      fullName: fullName.trim(),
      email: emailValue,
      dateOfBirth: dateOfBirth || undefined,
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

  return (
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

      <TextField
        label="Mobile number"
        value={`+91 ${profile.phone}`}
        readOnly
        helper="Registered numbers can't be changed in the app."
      />

      <TextField
        label="Email"
        type="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        autoComplete="email"
        placeholder="you@example.com"
      />

      <TextField
        label="Date of birth (optional)"
        type="date"
        value={dateOfBirth}
        onChange={(e) => setDateOfBirth(e.target.value)}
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
  );
}
