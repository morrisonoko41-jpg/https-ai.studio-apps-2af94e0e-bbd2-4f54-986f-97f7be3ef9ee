const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const template = path.join(root, 'templates/basic-android');
const outputRoot = path.join(root, 'generated');

function generate(spec) {
  const required = ['name', 'packageName', 'description'];

  for (const key of required) {
    if (!spec[key] || typeof spec[key] !== 'string') {
      throw new Error(`Missing or invalid field: ${key}`);
    }
  }

  if (!/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,}$/.test(spec.packageName)) {
    throw new Error('Invalid Android package name.');
  }

  const safeName = spec.name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const output = path.join(outputRoot, safeName);

  fs.rmSync(output, { recursive: true, force: true });
  fs.mkdirSync(output, { recursive: true });

  fs.cpSync(template, output, { recursive: true });

  const javaPath = path.join(
    output,
    'app/src/main/java/com/morrison/botapp/MainActivity.java'
  );

  const javaDirectory = path.join(
    output,
    'app/src/main/java',
    ...spec.packageName.split('.')
  );

  fs.mkdirSync(javaDirectory, { recursive: true });

  let java = fs.readFileSync(javaPath, 'utf8');
  java = java.replace('com.morrison.botapp', spec.packageName);
  java = java.replaceAll('Morrison Bot App', JSON.stringify(spec.name).slice(1, -1));
  java = java.replace(
    'Welcome! Your Android application is ready.',
    JSON.stringify(spec.description).slice(1, -1)
  );

  fs.writeFileSync(path.join(javaDirectory, 'MainActivity.java'), java);
  fs.unlinkSync(javaPath);

  const gradlePath = path.join(output, 'app/build.gradle');
  let gradle = fs.readFileSync(gradlePath, 'utf8');
  gradle = gradle.replaceAll('com.morrison.botapp', spec.packageName);
  fs.writeFileSync(gradlePath, gradle);

  const manifestPath = path.join(output, 'app/src/main/AndroidManifest.xml');
  let manifest = fs.readFileSync(manifestPath, 'utf8');
  manifest = manifest.replace('Morrison Bot App', spec.name);
  fs.writeFileSync(manifestPath, manifest);

  console.log(`Generated project: ${output}`);
  console.log(`App: ${spec.name}`);
  console.log(`Package: ${spec.packageName}`);
}

try {
  const specPath = process.argv[2];
  if (!specPath) throw new Error('Usage: node generate.js <app-spec.json>');

  const spec = JSON.parse(fs.readFileSync(path.resolve(specPath), 'utf8'));
  generate(spec);
} catch (error) {
  console.error(`Generation failed: ${error.message}`);
  process.exit(1);
}
