import { describe, expect, it } from 'vitest';

import {
  getMissingOnboardingFields,
  getOnboardingStep,
  hasStartedOnboarding,
  isOnboardingProfileComplete,
} from '@/lib/onboarding-profile';

// Legal minimum to issue a CP12: engineer name + Gas Safe number. Company
// details must NOT block issuing (audit: Reg 36(3)(h)/(i)).
const legalMinimum = {
  full_name: 'A. Engineer',
  gas_safe_number: '123456',
};

describe('isOnboardingProfileComplete', () => {
  it('is complete with only engineer name + Gas Safe number (no company details)', () => {
    expect(isOnboardingProfileComplete(legalMinimum)).toBe(true);
    expect(getMissingOnboardingFields(legalMinimum)).toEqual([]);
  });

  it('accepts default_engineer_name in place of full_name', () => {
    expect(isOnboardingProfileComplete({ default_engineer_name: 'B. Engineer', gas_safe_number: '654321' })).toBe(true);
  });

  it('does NOT require company address / phone / postcode', () => {
    expect(isOnboardingProfileComplete({ ...legalMinimum, company_address: '', company_postcode: '', company_phone: '' })).toBe(true);
  });

  it('blocks when the Gas Safe number is missing or malformed', () => {
    expect(isOnboardingProfileComplete({ full_name: 'A. Engineer' })).toBe(false);
    expect(isOnboardingProfileComplete({ full_name: 'A. Engineer', gas_safe_number: '12' })).toBe(false);
    expect(getMissingOnboardingFields({ full_name: 'A. Engineer' })).toContain('Gas Safe number');
  });

  it('blocks when the engineer name is missing', () => {
    expect(isOnboardingProfileComplete({ gas_safe_number: '123456' })).toBe(false);
    expect(getMissingOnboardingFields({ gas_safe_number: '123456' })).toContain('Engineer name');
  });
});

// The shape that stranded a real signup: step 1 saved, the optional business
// step skipped, no Gas Safe number yet. Routing to step 2 (optional) left them
// looping — the dashboard gate bounced them back to a step that could never
// satisfy it.
const skippedBusinessStep = {
  full_name: 'A. Engineer',
  date_of_birth: '1985-03-15',
  profession: 'Gas Engineer',
  company_name: '',
  company_address: '',
  company_postcode: '',
  company_phone: '',
  gas_safe_number: '',
};

describe('getOnboardingStep', () => {
  it('routes to the Gas Safe step, not the optional business step, when only Gas Safe is blocking', () => {
    expect(getOnboardingStep(skippedBusinessStep)).toBe(3);
  });

  it('never routes to a step that cannot resolve what is blocking', () => {
    const step = getOnboardingStep(skippedBusinessStep);
    const missing = getMissingOnboardingFields(skippedBusinessStep);
    expect(missing).toContain('Gas Safe number');
    // Step 2 holds only optional company fields, so landing there would loop.
    expect(step).not.toBe(2);
  });

  it('routes to step 1 when the engineer name is what is blocking', () => {
    expect(getOnboardingStep({ gas_safe_number: '123456' })).toBe(1);
    expect(getOnboardingStep(null)).toBe(1);
  });

  it('prefers the blocking Gas Safe step over unfilled recommended fields', () => {
    // No DOB/profession (step 1, recommended) and no Gas Safe (step 3, required).
    expect(getOnboardingStep({ full_name: 'A. Engineer' })).toBe(3);
  });

  it('falls back to recommended fields once nothing is blocking', () => {
    const unblocked = { ...legalMinimum, date_of_birth: '1985-03-15', profession: 'Gas Engineer' };
    // Company details still empty, and they are no longer blocking anything.
    expect(getOnboardingStep(unblocked)).toBe(2);
  });

  it('treats a blank default_engineer_name the same way the completeness gate does', () => {
    // isOnboardingProfileComplete reads default_engineer_name ?? full_name, so a
    // blank one shadows full_name. The router must agree or the two disagree
    // about which field is missing and the engineer loops.
    const shadowed = { default_engineer_name: '', full_name: 'A. Engineer', gas_safe_number: '123456' };
    expect(isOnboardingProfileComplete(shadowed)).toBe(false);
    expect(getOnboardingStep(shadowed)).toBe(1);
  });
});

describe('hasStartedOnboarding', () => {
  it('is false for a fresh signup, which only has an email and password', () => {
    expect(hasStartedOnboarding(null)).toBe(false);
    expect(hasStartedOnboarding({})).toBe(false);
    expect(hasStartedOnboarding({ full_name: '   ' })).toBe(false);
  });

  it('is true once a name has been saved through the wizard', () => {
    expect(hasStartedOnboarding({ full_name: 'A. Engineer' })).toBe(true);
    expect(hasStartedOnboarding({ default_engineer_name: 'A. Engineer' })).toBe(true);
  });

  it('is true for the stranded profile, so "Save for later" is honoured', () => {
    expect(hasStartedOnboarding(skippedBusinessStep)).toBe(true);
    expect(isOnboardingProfileComplete(skippedBusinessStep)).toBe(false);
  });
});
