/**
 * Release version, from the image's `APP_VERSION` build-arg (release.yml,
 * image job). `||`, not `??`: Docker sets an `ARG` given no value to "".
 */
export const appVersion: string = process.env.APP_VERSION || '0.0.0';
