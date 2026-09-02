# =============================================================================
# AI Engine Configuration
# =============================================================================
# Loads configuration from environment variables using Pydantic BaseSettings.
# =============================================================================

from pydantic_settings import BaseSettings
from typing import Optional


class Settings(BaseSettings):
    """Application configuration loaded from environment variables."""

    # Redis
    redis_url: str = "redis://localhost:6379"

    # Model paths
    model_path: str = "./models"

    # Fraud detection thresholds
    fraud_threshold: float = 0.85
    block_ttl: int = 86400  # 24 hours in seconds

    # Redis Streams
    fraud_stream_name: str = "fraud:transactions"
    fraud_consumer_group: str = "fraud-detection-group"
    consumer_name: Optional[str] = None  # Auto-generated from hostname

    # Logging
    log_level: str = "info"

    # Server
    host: str = "0.0.0.0"
    port: int = 8000

    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"


settings = Settings()
