export type GameErrorCode =
  | 'LOCKED' | 'TAKEN' | 'CAP' | 'NOT_FOUND' | 'FORBIDDEN' | 'INVALID' | 'CONFLICT'

export class GameError extends Error {
  code: GameErrorCode
  constructor(code: GameErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'GameError'
    this.code = code
  }
}
