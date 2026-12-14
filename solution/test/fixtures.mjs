// Shared test data.
export const SAYS_TESTING = [
  "The feature is done, I'll test it",
  'try it on the simulator',
  'check it in the browser',
  'ok test it',
  'Ready for testing',
  'let me run the app',
  "I'll test it manually",
];

// Commands the classifier calls a test run or app start. The shell fast path must send every one to Node.
export const TEST_COMMANDS = [
  'npm test', 'pnpm test -- --watch=false', 'yarn dev', 'npm run test:unit', 'npm run e2e', 'npx expo start',
  'npx react-native run-ios', 'CI=1 npx jest src', 'pytest -q', 'python -m pytest tests', 'go test ./...',
  'cargo test', 'xcodebuild -scheme App -destination "platform=iOS Simulator,name=iPhone 16" build',
  'xcrun simctl boot "iPhone 16"', 'open -a Simulator', 'npx vite', 'next dev', 'flutter run', 'make test',
  './gradlew connectedAndroidTest', 'python manage.py runserver', 'cd app && npm start', 'bundle exec rspec',
];
