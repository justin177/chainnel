const fs = require('fs');
const JavaScriptObfuscator = require('javascript-obfuscator');
const Terser = require('terser');

const filesToProcess = [
    {
        input: './worker.js',
        output: './worker.min.js'
    },
    {
        input: './worker.snippets.js',
        output: './worker.snippets.min.js'
    }
];

filesToProcess.forEach(file => {
    fs.readFile(file.input, 'utf8', (err, code) => {
        if (err) {
            console.error(`Error reading the input file ${file.input}:`, err);
            return;
        }

        const obfuscationResult = JavaScriptObfuscator.obfuscate(code, {
            compact: true,
            controlFlowFlattening: true,
            controlFlowFlatteningThreshold: 1,
            numbersToExpressions: true,
            simplify: true,
            stringArrayShuffle: true,
            splitStrings: true,
            stringArrayThreshold: 1
        });

        const obfuscatedCode = obfuscationResult.getObfuscatedCode();

        Terser.minify(obfuscatedCode).then(minified => {
            fs.writeFile(file.output, minified.code, (err) => {
                if (err) {
                    console.error(`Error writing the output file ${file.output}:`, err);
                } else {
                    console.log(`Successfully obfuscated and minified ${file.input} to ${file.output}`);
                }
            });
        }).catch(err => {
            console.error(`Error during minification of ${file.input}:`, err);
        });
    });
});