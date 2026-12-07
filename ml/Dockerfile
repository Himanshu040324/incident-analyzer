# ML scoring service. Build context: ml/
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY features.py ./
COPY serving ./serving
COPY models ./models
RUN useradd -m app
USER app
EXPOSE 8100
CMD ["python", "-m", "uvicorn", "serving.app:app", "--host", "0.0.0.0", "--port", "8100"]
