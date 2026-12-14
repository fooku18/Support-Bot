import { runNativeAdapter } from './native-application.js';

runNativeAdapter(process.env).catch(() => {
  // Configuration may contain credentials. Native startup never falls back to
  // the agent or logs raw SDK, service or environment errors.
  console.error(
    'Native adapter startup refused; check native configuration and service readiness.',
  );
  process.exitCode = 1;
});
