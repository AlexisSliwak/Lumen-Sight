export class CameraBindingError extends Error {
  override name = 'CameraBindingError';
}

export class CameraAuthenticationError extends Error {
  constructor(message = 'Camera authentication failed.') {
    super(message);
    this.name = 'CameraAuthenticationError';
  }
}

export function isCameraAuthenticationDiagnostic(message: string): boolean {
  return /\b(?:401|403)\b|not[ _-]?authorized|unauthori[sz]ed|authentication (?:failed|required)|invalid credentials/iu
    .test(message);
}
