// A transport timeout or server error can arrive after commit. Reuse the operation
// and its quoted inputs until a receipt is observed. A rejected retry only describes
// that attempt, so it cannot settle a previous uncertain response.
export function isRejectedMutation(code: string | undefined) {
  return (
    !!code &&
    [
      'BAD_REQUEST',
      'FORBIDDEN',
      'UNAUTHORIZED',
      'NOT_FOUND',
      'CONFLICT',
      'PRECONDITION_FAILED',
      'TOO_MANY_REQUESTS',
      'UNPROCESSABLE_CONTENT',
      'PAYMENT_REQUIRED',
    ].includes(code)
  );
}
