/** One error shape for every failure: { error: { code, message, details?, request_id } } */
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new AppError(404, 'NOT_FOUND', `${what} not found`);
export const unauthorized = () => new AppError(401, 'UNAUTHORIZED', 'Missing or invalid credentials');
