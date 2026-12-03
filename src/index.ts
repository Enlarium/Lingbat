// Browser-safe entry point: no Node imports. A GUI can use everything here directly
// and handle loading/saving itself (fetch, File System Access API, localStorage, ...).

export { Lexicon, ChangeCheck, type WordView, type WordAnalysis, type LanguageSettings } from "./lexicon.ts";
export { searchSettings, type SearchHit, type SearchArea } from "./search.ts";
export { Stepwise, type Progress } from "./stepwise.ts";
export { statistics, statisticsStepwise, formatStatistics, STAT_SOURCES, type Statistics, type StatisticsOptions, type StatSource } from "./stats.ts";
export { CompiledPattern } from "./patterns.ts";
export { FeatureSpace, parseSpec, specMatches, specToString, cellKey, groupCells, labelName, labelSpec, type CellGroup } from "./features.ts";
export { Orthography, type Transcription } from "./orthography.ts";
export { SpellingRules, BUILT_IN_CLASSES, CONSTRAINTS, POSITIONS, type SpellingProblem, type Constraint } from "./spelling.ts";
export { parseAlphabet } from "./alphabet.ts";
export * as grammar from "./grammar.ts";
export { pythonRegexToJs, pythonReplacementToJs } from "./rules.ts";
export * from "./types.ts";
export { parseOverrides, parseMerges, parseStems, formatOverrides, formatMerges, formatStems } from "./input.ts";
export { zip, unzip, type ZipEntry } from "./zip.ts";
export { packLanguage, unpackLanguage, slug, splitDictionary, joinDictionary, PARTS, type LanguagePackage, type PackagedVersion, type LanguageParts } from "./package.ts";
export { undoTarget, readChain, versionText, pushVersion, toChain, CHECKPOINT, type VersionInfo, type ChainVersion } from "./versions.ts";
export { diff, applyDelta, jsonEqual, type Delta } from "./delta.ts";
export { describeChanges } from "./diff.ts";
