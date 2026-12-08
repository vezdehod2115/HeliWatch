package dev.heliwatch

import androidx.core.content.FileProvider

// Own provider class so manifest merging cannot combine our paths with another library's provider.
class UpdateFileProvider : FileProvider()
