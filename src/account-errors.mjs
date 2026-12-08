export class AccountValidationError extends Error {
  constructor(message = '账号配置无效。', status = 400, fields = {}) {
    super(message);
    this.name = 'AccountValidationError';
    this.status = status;
    this.fields = fields;
  }
}
