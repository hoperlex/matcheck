/** Отказ команды перемещения: статус ответа, код и текст для человека. */
export class TransferError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TransferError';
  }
}
