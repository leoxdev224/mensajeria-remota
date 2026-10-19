const required = (name, minimum = 1) => {
  const value = process.env[name];
  if (!value || value.length < minimum || value.includes('replace-with-')) {
    throw new Error(`Missing or unsafe configuration value: ${name}`);
  }
  return value;
};

const number = (name, fallback, min, max) => {
  const value = Number.parseInt(process.env[name] ?? String(fallback), 10);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}; expected an integer from ${min} to ${max}`);
  }
  return value;
};

export const config = Object.freeze({
  port: number('PORT', 3000, 1, 65535),
  db: {
    host: required('DB_HOST'),
    port: number('DB_PORT', 5432, 1, 65535),
    database: required('DB_NAME'),
    user: required('DB_USER'),
    password: required('DB_PASSWORD', 12)
  },
  jwtSecret: required('JWT_SECRET', 32),
  trustedProxyHops: number('TRUST_PROXY_HOPS', 1, 0, 2),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  sessionTtlHours: number('SESSION_TTL_HOURS', 8, 1, 24),
  controlTtlSeconds: number('CONTROL_TTL_SECONDS', 45, 15, 300),
  maxUploadMb: number('MAX_UPLOAD_MB', 10, 1, 50),
  maxImagePixels: number('MAX_IMAGE_PIXELS', 24000000, 1000000, 40000000),
  mediaQuotaMb: number('MEDIA_QUOTA_MB', 1024, 10, 100000),
  maxMediaFiles: number('MAX_MEDIA_FILES', 2000, 10, 100000),
  auditRetentionDays: number('AUDIT_RETENTION_DAYS', 180, 30, 3650),
  seed: {
    adminUsername: process.env.SEED_ADMIN_USERNAME || '',
    adminPassword: process.env.SEED_ADMIN_PASSWORD || '',
    operatorUsername: process.env.SEED_OPERATOR_USERNAME || '',
    operatorPassword: process.env.SEED_OPERATOR_PASSWORD || ''
  },
  desktop: {
    host: required('DESKTOP_HOST'),
    port: number('DESKTOP_PORT', 5901, 1, 65535),
    controlPort: number('DESKTOP_CONTROL_PORT', 6081, 1, 65535),
    controlToken: required('DESKTOP_CONTROL_TOKEN', 32)
  }
});
