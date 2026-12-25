import crypto from 'node:crypto';

// Someone who hasn't signed up still gets their own private account, so their
// tickets and messages are never shared with other visitors.
export const DEMO_EMAIL = 'alex.demo@subcurrent.app';
export const newGuestEmail = () => `guest-${crypto.randomBytes(12).toString('hex')}@subcurrent.app`;
export const isGuestEmail = (e) => /^guest-[a-f0-9]{24}@subcurrent\.app$/.test(e || '');
