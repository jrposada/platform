// babel-preset-expo inlines only literal `process.env.EXPO_PUBLIC_*` reads into
// release bundles, so each variable is read here by its full name rather than
// through a computed key.
const ENV_VARIABLES: Record<string, string | undefined> = {
  PUBLIC_API_BASE_URL: process.env.EXPO_PUBLIC_API_BASE_URL,
};

function getEnvVariable(key: string): string {
  const value = Object.hasOwn(ENV_VARIABLES, key)
    ? ENV_VARIABLES[key]
    : undefined;

  if (value === undefined) {
    throw new Error(`Environment variable ${key} is not defined`);
  }

  return value;
}

export { getEnvVariable };
