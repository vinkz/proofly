import type { Tables } from '@/lib/database.types';

export type OnboardingProfileShape = Pick<
  Tables<'profiles'>,
  | 'full_name'
  | 'date_of_birth'
  | 'profession'
  | 'company_name'
  | 'company_address'
  | 'company_postcode'
  | 'company_phone'
  | 'default_engineer_name'
  | 'default_engineer_id'
  | 'gas_safe_number'
>;

// Legal minimum to issue a compliant CP12 (HSE / Reg 36(3)(h),(i)): the
// engineer's name and Gas Safe registration number. Everything else (company
// details, ID card, DOB, profession) is conventional and captured as
// recommended — it must never hard-block issuing a certificate.
export const ONBOARDING_REQUIRED_FIELDS: Array<{ key: keyof OnboardingProfileShape; label: string }> = [
  { key: 'default_engineer_name', label: 'Engineer name' },
  { key: 'gas_safe_number', label: 'Gas Safe number' },
];

// Conventional profile fields — improve the certificate but are optional.
export const ONBOARDING_RECOMMENDED_FIELDS: Array<{ key: keyof OnboardingProfileShape; label: string }> = [
  { key: 'company_name', label: 'Company name' },
  { key: 'company_address', label: 'Company address line 1' },
  { key: 'company_postcode', label: 'Company postcode' },
  { key: 'company_phone', label: 'Company phone' },
  { key: 'default_engineer_id', label: 'Engineer ID card number' },
];

export const GAS_SAFE_NUMBER_PATTERN = /^\d{6}$/;
export const ENGINEER_ID_CARD_NUMBER_PATTERN = /^\d{7}$/;
export const GAS_SAFE_NUMBER_MESSAGE = 'Gas Safe registration number must be 6 digits';
export const ENGINEER_ID_CARD_NUMBER_MESSAGE = 'Engineer ID card number must be 7 digits';

function hasValue(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0;
}

// The engineer's name can be held in either column. Every gate and every
// "where do I send them" decision must read it the same way — if the gate and
// the router disagree about which field is missing, the router sends the
// engineer to a step that cannot satisfy the gate, and they loop.
function engineerNameValue(profile: Partial<OnboardingProfileShape> | null | undefined) {
  return profile?.default_engineer_name ?? profile?.full_name;
}

export function isOnboardingProfileComplete(profile: Partial<OnboardingProfileShape> | null | undefined) {
  if (!profile) return false;

  return ONBOARDING_REQUIRED_FIELDS.every(({ key }) => {
    const value = key === 'default_engineer_name' ? engineerNameValue(profile) : profile[key];
    if (!hasValue(value)) return false;
    if (key === 'gas_safe_number') return GAS_SAFE_NUMBER_PATTERN.test(String(value).trim());
    if (key === 'default_engineer_id') return ENGINEER_ID_CARD_NUMBER_PATTERN.test(String(value).trim());
    return true;
  });
}

export function getMissingOnboardingFields(profile: Partial<OnboardingProfileShape> | null | undefined) {
  if (!profile) return ONBOARDING_REQUIRED_FIELDS.map((field) => field.label);

  return ONBOARDING_REQUIRED_FIELDS.filter(({ key }) => {
    const value = key === 'default_engineer_name' ? engineerNameValue(profile) : profile[key];
    if (!hasValue(value)) return true;
    if (key === 'gas_safe_number') return !GAS_SAFE_NUMBER_PATTERN.test(String(value).trim());
    if (key === 'default_engineer_id') return !ENGINEER_ID_CARD_NUMBER_PATTERN.test(String(value).trim());
    return false;
  }).map((field) => field.label);
}

// Wizard steps, mirroring `steps` in onboarding-wizard.tsx:
// 1 "About you", 2 "Your business (optional)", 3 "Engineer details".
const STEP_ABOUT_YOU = 1;
const STEP_BUSINESS = 2;
const STEP_ENGINEER_DETAILS = 3;

// Signup collects only an email and a password, so a saved engineer name can
// only have come from the wizard (or Settings). That makes it a reliable "this
// engineer has been through onboarding at least once" marker — which is what
// lets callers honour "Save for later" instead of forcing the wizard forever.
export function hasStartedOnboarding(profile: Partial<OnboardingProfileShape> | null | undefined) {
  if (!profile) return false;
  // Deliberately looser than engineerNameValue(): either column carrying a name
  // means they typed something here, even if the other is blank.
  return hasValue(profile.full_name) || hasValue(profile.default_engineer_name);
}

export function getOnboardingStep(profile: Partial<OnboardingProfileShape> | null | undefined) {
  // Route to whichever legally-required field is actually blocking completion,
  // and only then to merely-unfilled ones. Routing by "first step with any
  // empty field" strands anyone who skipped the optional business step: step 2
  // cannot change their completeness, so the gate sends them straight back to
  // it, forever. The blocking fields are the ones in ONBOARDING_REQUIRED_FIELDS.
  if (!hasValue(engineerNameValue(profile))) return STEP_ABOUT_YOU;
  if (!GAS_SAFE_NUMBER_PATTERN.test(String(profile?.gas_safe_number ?? '').trim())) {
    return STEP_ENGINEER_DETAILS;
  }

  // Nothing is blocking any more — resume at the first step still missing
  // recommended detail, so a returning engineer lands somewhere useful.
  if (!hasValue(profile?.date_of_birth) || !hasValue(profile?.profession)) return STEP_ABOUT_YOU;
  if (
    !hasValue(profile?.company_name) ||
    !hasValue(profile?.company_address) ||
    !hasValue(profile?.company_postcode) ||
    !hasValue(profile?.company_phone)
  ) {
    return STEP_BUSINESS;
  }
  if (!ENGINEER_ID_CARD_NUMBER_PATTERN.test(String(profile?.default_engineer_id ?? '').trim())) {
    return STEP_ENGINEER_DETAILS;
  }

  return STEP_ABOUT_YOU;
}
