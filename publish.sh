#!/bin/bash
npm run build
npm run pack:check
npm publish ./dist