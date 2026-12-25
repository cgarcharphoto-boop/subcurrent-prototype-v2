export function notFound(req, res) {
  res.status(404).json({ error: 'Not found' });
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, next) {
  if (err.name === 'ZodError') {
    return res.status(400).json({ error: 'Invalid request', issues: err.issues });
  }
  if (err.code === 'P2002') return res.status(409).json({ error: 'That is already in use' });
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  // Errors we raise on purpose carry a status. Anything else is a bug or a
  // database error, whose text can name tables, columns and hosts.
  res.status(status).json({ error: err.publicMessage || (err.status && err.message) || 'Something went wrong. Try again.' });
}

export function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
