/**
 * Shared backend validation & safe error formatting utilities.
 */

const INDIAN_MOBILE_REGEX = /^(?:\+91|91|0)?([6-9]\d{9})$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export const validateIndianMobile = (value, { required = true, label = 'Mobile number' } = {}) => {
  const raw = String(value ?? '').trim();
  if (!raw) {
    return required
      ? { valid: false, normalized: '', error: `${label} is required.` }
      : { valid: true, normalized: '', error: '' };
  }

  if (/[a-zA-Z]/.test(raw)) {
    return { valid: false, normalized: '', error: 'Please enter a valid 10-digit mobile number.' };
  }

  const cleaned = raw.replace(/[\s\-()]/g, '');
  const match = cleaned.match(INDIAN_MOBILE_REGEX);
  if (!match) {
    return { valid: false, normalized: '', error: 'Please enter a valid 10-digit Indian mobile number.' };
  }

  return { valid: true, normalized: match[1], error: '' };
};

export const validateEmailAddress = (value, { required = false, label = 'Email address' } = {}) => {
  const trimmed = String(value ?? '').trim().toLowerCase();
  if (!trimmed) {
    return required
      ? { valid: false, normalized: '', error: `${label} is required.` }
      : { valid: true, normalized: '', error: '' };
  }

  if (!EMAIL_REGEX.test(trimmed)) {
    return { valid: false, normalized: '', error: 'Please enter a valid email address.' };
  }

  return { valid: true, normalized: trimmed, error: '' };
};

export const validateContactFields = ({ phone, altPhone, email }, { phoneRequired = true, emailRequired = false } = {}) => {
  const errors = {};
  let normalizedPhone = '';
  let normalizedEmail = '';

  if (phone !== undefined) {
    const res = validateIndianMobile(phone, { required: phoneRequired, label: 'Mobile number' });
    if (!res.valid) errors.phone = res.error;
    else normalizedPhone = res.normalized;
  }

  if (altPhone !== undefined && String(altPhone).trim() !== '') {
    const res = validateIndianMobile(altPhone, { required: false, label: 'Alternative phone' });
    if (!res.valid) errors.altPhone = 'Please enter a valid 10-digit alternative mobile number.';
  }

  if (email !== undefined) {
    const res = validateEmailAddress(email, { required: emailRequired, label: 'Email address' });
    if (!res.valid) errors.email = res.error;
    else normalizedEmail = res.normalized;
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    message: Object.values(errors)[0] || '',
    normalizedPhone,
    normalizedEmail
  };
};

export const formatApiError = (err, fallback = 'Failed to save the record. Please try again.') => {
  if (!err) return fallback;
  if (err.code === 11000) {
    const field = Object.keys(err.keyPattern || {})[0] || '';
    if (/email/i.test(field)) return 'This email address is already registered.';
    if (/phone/i.test(field)) return 'This mobile number is already registered.';
    return 'A record with these details already exists.';
  }
  if (err.name === 'CastError') {
    return 'Invalid reference or identifier provided.';
  }
  if (err.name === 'ValidationError') {
    const first = Object.values(err.errors || {})[0];
    return first?.message || fallback;
  }
  return err.message || fallback;
};
