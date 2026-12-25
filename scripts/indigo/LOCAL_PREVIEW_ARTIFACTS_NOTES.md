# Lightweight ignored artifact directories

local-preview-artifacts.ts owns the existing localPreviewArtifacts implementation.
local-application-preview.ts imports and re-exports it for source compatibility.
The function body and its private ancestor helper were extracted unchanged: paths
stay absolute, normalized, inside an .agent-tmp component, free of redirected
ancestors and actually ignored by Git. Existing directories must be empty; new
directories are created only after those checks. No repository is initialized by
this helper. Error messages, creation behavior and file formats stay unchanged.

Operator code that only needs this directory primitive should import the small
module directly. Importing the full application-preview pipeline also imports
source/profile/compiler tooling, which is inappropriate inside a detached data
operator. This split does not relax compiler dependency or dynamic-load checks.

Private adapters still own application-specific read-only roots, file permissions,
before-image authentication, exclusive file creation and database authority. A
Git-ignored directory is not encryption, a reviewed snapshot or an apply permit.
Use the normal preview module for actual application preview/build operations.
