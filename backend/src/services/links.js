import { z } from 'zod';

// z.url() accepts javascript: links, which would run in a fan's browser.
export const isHttpUrl = (v) => {
  try {
    return ['http:', 'https:'].includes(new URL(v).protocol);
  } catch {
    return false;
  }
};
export const httpUrl = (max) => z.string().trim().max(max).refine(isHttpUrl, 'Use a link that starts with https://');
