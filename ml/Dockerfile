# ML scoring service. Build context: ml/
FROM python:3.12-slim
WORKDIR /app
# one thread per native library: a request scores a few rows, and one thread per CPU made
# every call fight Kafka and Elasticsearch for the CPUs (plan item 33)
ENV OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY features.py ./
COPY serving ./serving
COPY models ./models
RUN useradd -m app
USER app
EXPOSE 8100
CMD ["python", "-m", "uvicorn", "serving.app:app", "--host", "0.0.0.0", "--port", "8100"]
