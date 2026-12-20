function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }

  if (error.name === "ValidationError" || error.name === "CastError") {
    return res.status(400).json({ message: "The submitted data is invalid." });
  }

  if (error.code === 11000) {
    const message = error.keyPattern?.email
      ? "An account with that email already exists."
      : "A record with that value already exists.";
    return res.status(409).json({ message });
  }

  if (error instanceof Error && error.name === "MulterError") {
    const message = error.code === "LIMIT_FILE_SIZE"
      ? "Uploaded file is too large. Please upload a smaller file."
      : error.message;
    return res.status(400).json({ message });
  }
  if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ message: error.message });
  }

  console.error(error);
  return res.status(500).json({ message: "An unexpected server error occurred." });
}

module.exports = errorHandler;
